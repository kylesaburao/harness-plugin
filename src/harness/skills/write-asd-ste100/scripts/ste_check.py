#!/usr/bin/env python3
"""Check technical prose against deterministic and heuristic STE constraints."""

from __future__ import annotations

from bisect import bisect_left
from collections.abc import Iterable
from dataclasses import dataclass
from functools import lru_cache
import argparse
import errno
import json
import re
import stat
import sys
from pathlib import Path
from typing import Any

from ste_data import (
    LAYERS,
    SOURCE_SOFTWARE,
    ReferencesError,
    ensure_references_loaded,
    load_dictionary,
    load_software_terms,
    load_terms,
    merge_layers,
    report_reference_error,
)

from ste_cli import InvocationError, Parser, report_invocation_error
from ste_source import (
    INPUT_FORMATS,
    JS_FORMATS,
    PYTHON,
    SOURCE_FORMATS,
    SourceAnalysis,
    canonical_source,
    check_js_readiness,
    check_python_runtime,
    js_paths,
    prepare_sources,
    resolve_inputs,
)

WORD = re.compile(r"[A-Za-z]+(?:-[A-Za-z]+)*(?:'[A-Za-z]+)?")
SENTENCE = re.compile(r"[^.!?]+[.!?]?")
CONTRACTION = re.compile(
    r"\b(?:[A-Za-z]+n't|(?:I|you|we|they|he|she|it|that|there|what|who|where|when|why|how)'(?:m|re|ve|ll|d|s))\b",
    re.I,
)
PASSIVE = re.compile(r"\b(?:am|are|is|was|were|be|been|being)\s+(?:\w+\s+){0,2}\w+(?:ed|en)\b", re.I)
PROTECTED = [
    re.compile(r"`[^`\n]+`"),
    re.compile(r"https?://\S+|www\.\S+", re.I),
    re.compile(r"(?<!\w)(?:~?/|\.\.?/)[^\s,;:()]+"),
    re.compile(r"\b[A-Za-z]:\\[^\s]+"),
    re.compile(r"(?<!\w)--?[A-Za-z][\w-]*(?:=[^\s]+)?"),
    re.compile(r"\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[A-Za-z]+::[A-Za-z_:]+|[A-Za-z]+\.[A-Za-z_][\w.]*)\b"),
    re.compile(r"\b[A-Za-z_][A-Za-z0-9_]*\(\)"),
    re.compile(r'"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’'),
]
DIAGNOSTIC = re.compile(r"^\s*(?:error|warning|fatal|traceback|exception|caused by|at )[:\s]", re.I)

# Annotation aliases. The repo configures no type checker, so these are plain runtime
# names kept only to document intent at the annotation sites.
Severity = Category = ActionType = str
Position = SourceSpan = Action = Finding = dict


def mask_spans(text: str, spans: Iterable[tuple[int, int]]) -> str:
    """Mask valid character-offset spans, including newlines, in one reconstruction."""
    merged: list[tuple[int, int]] = []
    for start, end in sorted(spans):
        if start == end:
            continue
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    pieces = []
    cursor = 0
    for start, end in merged:
        pieces.extend((text[cursor:start], " " * (end - start)))
        cursor = end
    pieces.append(text[cursor:])
    return "".join(pieces)


def protect_markdown(text: str) -> str:
    protected: list[tuple[int, int]] = []
    fence = None
    offset = 0
    for line in text.splitlines(keepends=True):
        stripped = line.lstrip()
        line_start = offset
        line_end = offset + len(line)
        delimiter = re.match(r"(`{3,}|~{3,})(.*)$", stripped.rstrip("\r\n"))
        if fence:
            protected.append((line_start, line_end))
            if delimiter and delimiter[1][0] == fence[0] and len(delimiter[1]) >= fence[1] and not delimiter[2].strip():
                fence = None
        elif delimiter:
            fence = (delimiter[1][0], len(delimiter[1]))
            protected.append((line_start, line_end))
        elif stripped.startswith(">") or DIAGNOSTIC.match(line):
            protected.append((line_start, line_end))
        offset = line_end
    for pattern in PROTECTED:
        for match in pattern.finditer(text):
            protected.append(match.span())
    return mask_spans(text, protected)


PHRASE_BEFORE = r"(?<![A-Za-z])"
PHRASE_AFTER = r"(?![A-Za-z])"


@lru_cache(maxsize=32)
def phrase_matchers(phrases: tuple[str, ...]) -> tuple[re.Pattern | None, tuple[re.Pattern, ...]]:
    """Compile one ordered phrase list once: an alternation gate and one pattern per phrase.

    Phrases are masked one at a time, longest first, over the whole text, so a
    longer phrase wins over a shorter one that overlaps it anywhere. A single
    alternation scan takes the leftmost match instead and would change findings,
    for example "get to" against "to be honest" in "I get to be honest.". The
    alternation is therefore only a gate. It has the same lookarounds, so it
    matches somewhere exactly when at least one phrase pattern does. When it does
    not match, no phrase matches, nothing is masked, and the pass can be skipped.
    """
    if not phrases:
        return None, ()
    gate = re.compile(
        PHRASE_BEFORE + "(?:" + "|".join(re.escape(phrase) for phrase in phrases) + ")" + PHRASE_AFTER,
        re.I,
    )
    patterns = tuple(
        re.compile(PHRASE_BEFORE + re.escape(phrase) + PHRASE_AFTER, re.I) for phrase in phrases
    )
    return gate, patterns


@dataclass(frozen=True)
class PhraseMatchers:
    protected_gate: re.Pattern | None
    protected_patterns: tuple[re.Pattern, ...]
    unapproved_gate: re.Pattern | None
    unapproved_patterns: tuple[tuple[str, re.Pattern], ...]


def prepare_phrases(approved_forms: dict, unapproved: dict, terms: dict) -> PhraseMatchers:
    """Prepare the two masking passes once for this invocation's vocabulary."""
    # Equal-length protected phrases can overlap. Break ties by spelling so
    # the hash order of the union cannot affect which words remain visible.
    protected = tuple(sorted(
        {key for key in approved_forms if " " in key} | {key for key in terms if " " in key},
        key=lambda key: (-len(key), key),
    ))
    # Unapproved ties retain dictionary order.
    flagged = tuple(sorted((key for key in unapproved if " " in key), key=len, reverse=True))
    gate, patterns = phrase_matchers(flagged)
    return PhraseMatchers(*phrase_matchers(protected), gate, tuple(zip(flagged, patterns)))


def position(newline_offsets: list[int], offset: int) -> Position:
    line = bisect_left(newline_offsets, offset)
    return {"offset": offset, "line": line, "column": offset - newline_offsets[line - 1]}


def trimmed_span(text: str, start: int, end: int) -> tuple[int, int]:
    while start < end and text[start].isspace():
        start += 1
    while end > start and text[end - 1].isspace():
        end -= 1
    return start, end


def blocks(masked: str) -> list:
    """Spans of text separated by blank lines, with surrounding space trimmed."""
    spans = []
    cursor = 0
    for separator in [*re.finditer(r"\n[ \t]*\n", masked), None]:
        segment_end = separator.start() if separator else len(masked)
        start, end = trimmed_span(masked, cursor, segment_end)
        if start < end:
            spans.append((start, end))
        if separator:
            cursor = separator.end()
    return spans


def make_finding(
    *,
    severity: Severity,
    rule: str,
    category: Category,
    problem: str,
    text: str,
    newline_offsets: list[int],
    start: int,
    end: int,
    action_type: ActionType,
    instruction: str,
    candidates: list[str],
    evidence: dict[str, Any],
) -> Finding:
    return {
        "id": "",
        "severity": severity,
        "rule": rule,
        "category": category,
        "problem": problem,
        "source": {
            "text": text[start:end],
            "start": position(newline_offsets, start),
            "end": position(newline_offsets, end),
        },
        "action": {
            "type": action_type,
            "instruction": instruction,
            "candidates": candidates,
        },
        "evidence": evidence,
    }


def contraction_candidates(value: str) -> list[str]:
    folded = value.casefold()
    irregular = {"won't": "will not", "can't": "cannot", "shan't": "shall not", "ain't": "is not"}
    if folded in irregular:
        return [irregular[folded]]
    if folded.endswith("n't"):
        return [f"{folded[:-3]} not"]
    base, suffix = folded.rsplit("'", 1)
    expansions = {
        "m": ["am"],
        "re": ["are"],
        "ve": ["have"],
        "ll": ["will"],
        "d": ["had", "would"],
        "s": ["has", "is"],
    }
    return [f"{base} {word}" for word in expansions.get(suffix, [])]


def sentence_limit(mode: str, sentence: str) -> int:
    if mode == "procedural":
        return 20
    if mode == "descriptive":
        return 25
    first = next(iter(WORD.finditer(sentence)), None)
    imperative_starts = {
        "add", "adjust", "apply", "attach", "check", "clean", "close", "connect", "do", "install",
        "make", "move", "open", "put", "remove", "replace", "set", "start", "stop", "turn", "use",
    }
    return 20 if first and first.group(0).casefold() in imperative_starts else 25


def count_words(sentence: str) -> int:
    # Parenthetical text, numbers with units, and hyphenated words count as one.
    # Protected spans (identifiers, URLs, paths, quotes, ...) are already replaced
    # by spaces before this function ever sees the text, so they are excluded from
    # the count entirely: identifiers are not prose.
    collapsed = re.sub(r"\([^()]*\)", " TOKEN ", sentence)
    collapsed = re.sub(r"\b\d+(?:\.\d+)?\s*[A-Za-z°%]+\b", " TOKEN ", collapsed)
    collapsed = re.sub(r"\b\d+(?:\.\d+)?\b", " TOKEN ", collapsed)
    return len(WORD.findall(collapsed))


def dictionary_candidates(records: list[dict]) -> list[str]:
    candidates: list[str] = []
    for record in records:
        for candidate in record["meaning_or_alternatives"]:
            if candidate not in candidates:
                candidates.append(candidate)
    return candidates[:5]


def check_file(
    text: str,
    mode: str,
    by_headword: dict,
    approved_forms: dict,
    unapproved: dict,
    terms: dict,
    report_unknown_terms: bool = True,
    *,
    phrases: PhraseMatchers | None = None,
) -> dict:
    return finalize(mode, collect_findings(
        text, mode, by_headword, approved_forms, unapproved, terms, report_unknown_terms,
        phrases=phrases,
    ))


def collect_findings(
    text: str,
    mode: str,
    by_headword: dict,
    approved_forms: dict,
    unapproved: dict,
    terms: dict,
    report_unknown_terms: bool = True,
    *,
    phrases: PhraseMatchers | None = None,
) -> list[Finding]:
    newline_offsets = [-1] + [i for i, character in enumerate(text) if character == "\n"]
    masked = protect_markdown(text)
    contraction_matches = list(CONTRACTION.finditer(masked))
    findings: list[Finding] = []

    for match in re.finditer(";", masked):
        findings.append(make_finding(
            newline_offsets=newline_offsets,
            severity="error", rule="8.1", category="semicolon",
            problem="Natural-language prose contains a semicolon.", text=text,
            start=match.start(), end=match.end(), action_type="rewrite_without_semicolon",
            instruction="Rewrite the text without a semicolon.", candidates=[], evidence={},
        ))
    for match in contraction_matches:
        findings.append(make_finding(
            newline_offsets=newline_offsets,
            severity="error", rule="4.2", category="contraction",
            problem="Natural-language prose contains a contraction.", text=text,
            start=match.start(), end=match.end(), action_type="expand_contraction",
            instruction="Expand this contraction.", candidates=contraction_candidates(match.group(0)), evidence={},
        ))

    block_spans = blocks(masked)
    for block_start, block_end in block_spans:
        for match in SENTENCE.finditer(masked, block_start, block_end):
            start, end = trimmed_span(masked, match.start(), match.end())
            if start == end:
                continue
            masked_sentence = masked[start:end]
            total = count_words(masked_sentence)
            limit = sentence_limit(mode, masked_sentence)
            if total > limit:
                rule = "5.1" if limit == 20 else "6.3"
                findings.append(make_finding(
                    newline_offsets=newline_offsets,
                    severity="error", rule=rule, category="long_sentence",
                    problem=f"The sentence has {total} words. The limit is {limit}.", text=text,
                    start=start, end=end, action_type="shorten_sentence",
                    instruction=f"Shorten the sentence to {limit} words or fewer.", candidates=[],
                    evidence={"word_count": total, "limit": limit},
                ))

    if mode in {"descriptive", "mixed"}:
        for start, end in block_spans:
            count = sum(1 for item in SENTENCE.finditer(masked, start, end) if item.group(0).strip())
            if count > 6:
                findings.append(make_finding(
                    newline_offsets=newline_offsets,
                    severity="error", rule="6.6", category="long_paragraph",
                    problem=f"The paragraph has {count} sentences. The limit is 6.", text=text,
                    start=start, end=end, action_type="split_paragraph",
                    instruction="Split this paragraph into shorter paragraphs.", candidates=[],
                    evidence={"sentence_count": count, "limit": 6},
                ))

    vocabulary_masked = mask_spans(masked, (match.span() for match in contraction_matches))
    if phrases is None:
        phrases = prepare_phrases(approved_forms, unapproved, terms)
    if phrases.protected_gate is not None and phrases.protected_gate.search(vocabulary_masked):
        for pattern in phrases.protected_patterns:
            spans = [match.span() for match in pattern.finditer(vocabulary_masked)]
            if spans:
                vocabulary_masked = mask_spans(vocabulary_masked, spans)
    patterns = phrases.unapproved_patterns
    if phrases.unapproved_gate is None or not phrases.unapproved_gate.search(vocabulary_masked):
        patterns = ()
    for phrase, pattern in patterns:
        matches = list(pattern.finditer(vocabulary_masked))
        if not matches:
            continue
        records = unapproved[phrase]
        source = records[0].get("source")
        for match in matches:
            if source == SOURCE_SOFTWARE:
                findings.append(make_finding(
                    newline_offsets=newline_offsets,
                    severity="review", rule=records[0].get("rule", "1.1"), category="overused_term",
                    problem="The expression is an overused AI-coding-assistant tic.", text=text,
                    start=match.start(), end=match.end(), action_type="review_overused_term",
                    instruction="Review this expression and consider an alternative an engineer would write.",
                    candidates=dictionary_candidates(records), evidence={"source": source},
                ))
            else:
                findings.append(make_finding(
                    newline_offsets=newline_offsets,
                    severity="error", rule="1.1", category="unapproved_expression",
                    problem="The expression is not approved.", text=text,
                    start=match.start(), end=match.end(), action_type="replace",
                    instruction="Replace this expression with an approved alternative.",
                    candidates=dictionary_candidates(records), evidence={"source": source},
                ))
        vocabulary_masked = mask_spans(vocabulary_masked, (match.span() for match in matches))

    for match in WORD.finditer(vocabulary_masked):
        token = match.group(0)
        key = token.casefold()
        if key.endswith("'s"):
            key = key[:-2]
        if key in terms or key in approved_forms:
            continue
        if key in unapproved:
            records = unapproved[key]
            source = records[0].get("source")
            if source == SOURCE_SOFTWARE:
                findings.append(make_finding(
                    newline_offsets=newline_offsets,
                    severity="review", rule=records[0].get("rule", "1.1"), category="overused_term",
                    problem="The word is an overused AI-coding-assistant tic.", text=text,
                    start=match.start(), end=match.end(), action_type="review_overused_term",
                    instruction="Review this word and consider an alternative an engineer would write.",
                    candidates=dictionary_candidates(records), evidence={"source": source},
                ))
            else:
                findings.append(make_finding(
                    newline_offsets=newline_offsets,
                    severity="error", rule="1.1", category="unapproved_word",
                    problem="The word is not approved.", text=text,
                    start=match.start(), end=match.end(), action_type="replace",
                    instruction="Replace this word with an approved alternative.",
                    candidates=dictionary_candidates(records), evidence={"source": source},
                ))
            continue
        if key in by_headword and any(entry["status"] == "approved" for entry in by_headword[key]):
            allowed = sorted({form for entry in by_headword[key] if entry["status"] == "approved" for form in entry["forms"]})
            findings.append(make_finding(
                newline_offsets=newline_offsets,
                severity="error", rule="1.4", category="unapproved_form",
                problem="The word form is not approved.", text=text,
                start=match.start(), end=match.end(), action_type="use_approved_form",
                instruction="Use an approved form of this word.", candidates=allowed, evidence={},
            ))
            continue
        if report_unknown_terms:
            findings.append(make_finding(
                newline_offsets=newline_offsets,
                severity="review", rule="1.5/1.12", category="unknown_term",
                problem="The term is not in the approved dictionary or project terminology.", text=text,
                start=match.start(), end=match.end(), action_type="review_terminology",
                instruction="Review this term as a possible technical noun or technical verb.", candidates=[],
                evidence={"normalized_term": key},
            ))

    for match in PASSIVE.finditer(masked):
        findings.append(make_finding(
            newline_offsets=newline_offsets,
            severity="warning", rule="3.6", category="passive_voice",
            problem="The text can contain passive voice.", text=text,
            start=match.start(), end=match.end(), action_type="review_active_voice",
            instruction="Review the agent and use active voice when it is suitable.", candidates=[], evidence={},
        ))
    for match in re.finditer(r"\b[A-Za-z]+ing\b", masked, re.I):
        key = match.group(0).casefold()
        if key not in approved_forms and key not in terms:
            findings.append(make_finding(
                newline_offsets=newline_offsets,
                severity="warning", rule="3.5", category="unapproved_ing_form",
                problem="The -ing form can be unapproved.", text=text,
                start=match.start(), end=match.end(), action_type="review_word_form",
                instruction="Review the word form and its technical-noun use.", candidates=[], evidence={},
            ))

    for match in re.finditer(r"\b(?:[A-Za-z][A-Za-z-]*\s+){3,}[A-Za-z][A-Za-z-]*\b", masked):
        words = WORD.findall(match.group(0))
        if 4 <= len(words) <= 6 and not any(word.casefold() in {"and", "or", "the", "a", "an", "to", "of", "in", "for", "with"} for word in words):
            findings.append(make_finding(
                newline_offsets=newline_offsets,
                severity="warning", rule="2.1", category="long_multiword_noun",
                problem="The possible multi-word noun has more than three words.", text=text,
                start=match.start(), end=match.end(), action_type="shorten_noun_phrase",
                instruction="Shorten this possible multi-word noun.", candidates=[],
                evidence={"word_count": len(words), "limit": 3},
            ))
    return findings


def finalize(mode: str, findings: list[Finding]) -> dict:
    """Order findings, assign file-local IDs, and derive the counts and outcome."""
    severity_order = {"error": 0, "warning": 1, "review": 2}
    findings.sort(key=lambda item: (item["source"]["start"]["offset"], severity_order[item["severity"]]))
    for number, item in enumerate(findings, 1):
        item["id"] = f"F{number:03d}"

    errors = sum(item["severity"] == "error" for item in findings)
    warnings = sum(item["severity"] == "warning" for item in findings)
    reviews = sum(item["severity"] == "review" for item in findings)
    unique_unknown_terms = len({
        item["evidence"]["normalized_term"]
        for item in findings
        if item["category"] == "unknown_term"
    })
    outcome = "fail" if errors else "review" if findings else "pass"
    return {
        "mode": mode,
        "outcome": outcome,
        "summary": {
            "total": len(findings),
            "errors": errors,
            "warnings": warnings,
            "reviews": reviews,
            "unique_unknown_terms": unique_unknown_terms,
        },
        "findings": findings,
    }


def check_source(
    text: str,
    analysis: SourceAnalysis,
    mode: str,
    by_headword: dict,
    approved_forms: dict,
    unapproved: dict,
    terms: dict,
    report_unknown_terms: bool = True,
    *,
    phrases: PhraseMatchers | None = None,
) -> dict:
    """Check each comment region on its own, then report in canonical-source positions.

    Regions are same-length masks, so region-local offsets shift by the region
    start. No region contains code, so no finding can span code.
    """
    newline_offsets = [-1] + [i for i, character in enumerate(text) if character == "\n"]
    findings: list[Finding] = []
    if phrases is None:
        phrases = prepare_phrases(approved_forms, unapproved, terms)
    for region in analysis.regions:
        for item in collect_findings(
            region.masked_text, mode, by_headword, approved_forms, unapproved, terms, report_unknown_terms,
            phrases=phrases,
        ):
            start = item["source"]["start"]["offset"] + region.start
            end = item["source"]["end"]["offset"] + region.start
            item["source"] = {
                "text": text[start:end],
                "start": position(newline_offsets, start),
                "end": position(newline_offsets, end),
            }
            findings.append(item)
    result = finalize(mode, findings)
    result["analysis"] = {
        "inputFormat": analysis.input_format,
        "scope": "comments",
        "commentCount": analysis.comment_count,
        "regionCount": len(analysis.regions),
        "skipped": [
            {
                "reason": item.reason,
                "source": {
                    "start": position(newline_offsets, item.start),
                    "end": position(newline_offsets, item.end),
                },
            }
            for item in analysis.skipped
        ],
    }
    return result


def plain_message(item: Finding) -> str:
    source = item["source"]["text"]
    evidence = item["evidence"]
    category = item["category"]
    if category == "semicolon":
        return "Do not use a semicolon in natural-language prose."
    if category == "contraction":
        return "Do not use a contraction."
    if category == "long_sentence":
        return f"Sentence has {evidence['word_count']} words; the limit is {evidence['limit']}."
    if category == "long_paragraph":
        return f"Paragraph has {evidence['sentence_count']} sentences; the limit is {evidence['limit']}."
    if category == "unapproved_expression":
        return f"Unapproved expression: {source}."
    if category == "unapproved_word":
        return f"Unapproved word: {source}."
    if category == "unapproved_form":
        return f"Unapproved form: {source}."
    if category == "unknown_term":
        return f"Unknown term; review it as a possible technical noun or verb: {source}."
    if category == "overused_term":
        return f"Overused AI-coding-assistant tic; consider an alternative: {source}."
    if category == "passive_voice":
        return "Possible passive voice; review the agent and context."
    if category == "unapproved_ing_form":
        return "Possible unapproved -ing form; review technical-noun use."
    return "Possible multi-word noun with more than three words."


def input_condition(error: OSError) -> str:
    if error.errno == errno.ENOENT:
        return "file does not exist"
    if error.errno in {errno.EACCES, errno.EPERM}:
        return "permission denied"
    return error.strerror or str(error)


def read_file_input(path: str) -> tuple[str | None, str | None]:
    candidate = Path(path)
    try:
        details = candidate.stat()
    except OSError as error:
        return None, input_condition(error)
    if not stat.S_ISREG(details.st_mode):
        return None, "not a regular file"
    try:
        return candidate.read_text(encoding="utf-8"), None
    except UnicodeDecodeError:
        return None, "invalid UTF-8"
    except OSError as error:
        return None, input_condition(error)


def read_inputs(paths: list[str]) -> list[tuple[str, str]]:
    if paths == ["-"]:
        try:
            sys.stdin.reconfigure(encoding="utf-8", errors="strict")
            return [("-", sys.stdin.read())]
        except UnicodeError:
            raise InvocationError(
                "input_read_failed", "standard input is not valid UTF-8",
                [{"path": "-", "condition": "invalid UTF-8"}],
            ) from None
        except OSError as error:
            condition = input_condition(error)
            raise InvocationError(
                "input_read_failed", f"standard input: {condition}",
                [{"path": "-", "condition": condition}],
            ) from error
    loaded: list[tuple[str, str]] = []
    failures: list[dict[str, str]] = []
    for path in paths:
        text, condition = read_file_input(path)
        if condition is not None:
            failures.append({"path": path, "condition": condition})
        else:
            loaded.append((path, text))
    if failures:
        raise InvocationError("input_read_failed", "one or more inputs could not be read", failures)
    return loaded


def make_batch(mode: str, results: list[tuple[str, dict]]) -> dict:
    files = []
    for path, result in results:
        file_result = {
            "path": path,
            "outcome": result["outcome"],
            "summary": result["summary"],
            "findings": result["findings"],
        }
        # Only source files carry analysis metadata; prose results keep their shape.
        if "analysis" in result:
            file_result["analysis"] = result["analysis"]
        files.append(file_result)
    summaries = [result["summary"] for _, result in results]
    errors = sum(summary["errors"] for summary in summaries)
    warnings = sum(summary["warnings"] for summary in summaries)
    reviews = sum(summary["reviews"] for summary in summaries)
    unknown_terms = {
        item["evidence"]["normalized_term"]
        for _, result in results
        for item in result["findings"]
        if item["category"] == "unknown_term"
    }
    passed_files = sum(result["outcome"] == "pass" for _, result in results)
    review_files = sum(result["outcome"] == "review" for _, result in results)
    failed_files = sum(result["outcome"] == "fail" for _, result in results)
    outcome = "fail" if failed_files else "review" if review_files else "pass"
    return {
        "mode": mode,
        "outcome": outcome,
        "summary": {
            "files": len(files),
            "passed_files": passed_files,
            "review_files": review_files,
            "failed_files": failed_files,
            "total": sum(summary["total"] for summary in summaries),
            "errors": errors,
            "warnings": warnings,
            "reviews": reviews,
            "unique_unknown_terms": len(unknown_terms),
        },
        "files": files,
    }


def print_plain(result: dict) -> None:
    for number, file_result in enumerate(result["files"]):
        if number:
            print()
        print(f"File: {file_result['path']}")
        analysis = file_result.get("analysis")
        if analysis:
            print(
                f"  Scope: {analysis['inputFormat']} comments only; {analysis['commentCount']} comments, "
                f"{analysis['regionCount']} prose regions checked, {len(analysis['skipped'])} sections skipped"
            )
        for item in file_result["findings"]:
            start = item["source"]["start"]
            print(
                f"  {start['line']}:{start['column']} [{item['severity']}] "
                f"[{item['rule']}] {plain_message(item)}"
            )
        print(f"Outcome: {file_result['outcome']}")
    print("\nAggregate summary:")
    for key in (
        "files", "passed_files", "review_files", "failed_files", "total",
        "errors", "warnings", "reviews", "unique_unknown_terms",
    ):
        print(f"  {key}: {result['summary'][key]}")


def layer_list(value: str) -> list:
    tokens = [token.strip() for token in value.split(",") if token.strip()]
    invalid = [token for token in tokens if token not in LAYERS]
    if not tokens or invalid:
        raise argparse.ArgumentTypeError(
            f"--layers must be a comma-separated list drawn from {', '.join(LAYERS)}"
        )
    return tokens


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    parser = Parser(prog="ste_check.py")
    parser.add_argument("files", nargs="*", help="Files to check, or - as the sole standard-input path")
    parser.add_argument("--mode", choices=("procedural", "descriptive", "mixed"))
    parser.add_argument(
        "--input-format", choices=INPUT_FORMATS, default="auto",
        help="How every input is read. auto (default) selects by file suffix: .md, .markdown, and .txt "
        "are prose, and Python, JavaScript, and TypeScript sources are checked by their comments only "
        "(not Python docstrings, which are strings). Standard input and other names need an explicit format.",
    )
    parser.add_argument("--terms", type=Path)
    parser.add_argument(
        "--layers", type=layer_list, default=list(LAYERS),
        help=f"Comma-separated vocabulary layers to check, drawn from {', '.join(LAYERS)} (default: all)",
    )
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--preflight", action="store_true", help="Validate references, selected terminology, and the source parser runtime that the "
         "input formats select, without reading input")
    json_output = "--json" in argv
    try:
        args = parser.parse_args(argv)
        if not args.preflight and (not args.files or not args.mode):
            parser.error("files and --mode are required unless --preflight is supplied")
        if "-" in args.files and args.files != ["-"]:
            parser.error("- is valid only as the sole input")
        specs = resolve_inputs(args.files, args.input_format)
    except InvocationError as error:
        report_invocation_error(error, json_output)
        return error.status
    routes = {spec.input_format for spec in specs}
    if args.input_format in SOURCE_FORMATS:
        routes.add(args.input_format)
    try:
        _, dictionary_rows = ensure_references_loaded()
    except ReferencesError as error:
        report_reference_error(error, args.json)
        return 2
    try:
        inputs = [] if args.preflight else read_inputs(args.files)
    except InvocationError as error:
        report_invocation_error(error, args.json)
        return 2
    try:
        terms = load_terms(args.terms) if "project" in args.layers else {}
    except ValueError as error:
        report_invocation_error(
            InvocationError("terms_invalid", str(error), remedy=f"correct the terminology file {args.terms} or omit --terms"),
            args.json,
        )
        return 2
    try:
        dictionary = load_dictionary(rows=dictionary_rows)
    except (OSError, UnicodeError, ValueError) as error:
        report_reference_error(
            ReferencesError("references_invalid", f"dictionary loading could not complete: {error}"), args.json
        )
        return 2
    layers = set(args.layers)
    software_entries = []
    if "software" in layers:
        try:
            software_entries = load_software_terms()
        except (OSError, UnicodeError, ValueError) as error:
            report_invocation_error(InvocationError("software_terms_invalid", str(error)), args.json)
            return 2
    merged = merge_layers(dictionary, software_entries, layers)
    inputs = [
        (path, canonical_source(text, path) if spec.is_source else text)
        for spec, (path, text) in zip(specs, inputs)
    ]
    try:
        # Each source route checks only its own runtime, so prose and Python
        # inputs never need Node.js.
        if PYTHON in routes:
            check_python_runtime()
        if routes & set(JS_FORMATS) and args.preflight:
            check_js_readiness(js_paths(specs))
        analyses = [] if args.preflight else prepare_sources(
            [(spec, text) for spec, (_, text) in zip(specs, inputs)]
        )
    except InvocationError as error:
        report_invocation_error(error, args.json)
        return error.status
    if args.preflight:
        print(json.dumps({"status": "ready"}) if args.json else "READY: references and terminology validated")
        return 0
    report_unknown_terms = "asd" in layers
    vocabulary = (merged.by_headword, merged.approved_forms, merged.unapproved, terms)
    phrases = prepare_phrases(merged.approved_forms, merged.unapproved, terms)
    results = [
        (path, check_file(text, args.mode, *vocabulary, report_unknown_terms=report_unknown_terms, phrases=phrases)
         if analysis is None else
         check_source(text, analysis, args.mode, *vocabulary, report_unknown_terms=report_unknown_terms, phrases=phrases))
        for (path, text), analysis in zip(inputs, analyses)
    ]
    result = make_batch(args.mode, results)
    if args.json:
        print(json.dumps({"result": result}, ensure_ascii=False))
    else:
        print_plain(result)
    return 1 if result["outcome"] == "fail" else 0


if __name__ == "__main__":
    raise SystemExit(main())
