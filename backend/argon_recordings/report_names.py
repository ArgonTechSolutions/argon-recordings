"""Prepare local, reviewable name edits from the report's original speaker assignments."""
from collections import defaultdict
import re
from typing import Literal

from .contracts import Strict
from .report_contract import Reference
from .speaker_review import OverrideView, project_passage_speakers


class ReportNameBatch(Strict):
    reference: Reference
    revision: int
    report_ids: list[str]
    skipped: int


class SpeakerRename(Strict):
    before: str
    after: str


class SpeakerNameEdit(Strict):
    kind: Literal['passage', 'heading', 'caption']
    index: int
    text: str


class ReportNameUpdate(Strict):
    reference: Reference
    names: list[SpeakerRename]
    edits: list[SpeakerNameEdit]


# Keep quoted speech, code and links literal, even inside an otherwise editable paragraph.
_PROTECTED = re.compile(r'''"[^"]*"|“[^”]*”|«[^»]*»|‘[^’]*’|(?<!\w)'[^']*'(?!\w)|`[^`]*`|(?<!\S)\S*(?:://|@)\S+''')


def name_update(db, report, current, previous, latest):
    # A reassignment, merge, or new diarization needs a different review.
    if not previous or any(previous.get(k) != latest[k] for k in ('turns', 'overrides', 'automatic_stale', 'model')):
        return None
    old = {s['id']: s['label'] for s in previous['speakers']}
    new = {s['id']: s['label'] for s in latest['speakers']}
    if old.keys() != new.keys():
        return None
    changes = {}
    aliases = defaultdict(set)
    for sid, label in old.items():
        number = int(sid.split('-')[1]) + 1
        defaults = [f'Speaker {number}', f'Hablante {number}']
        fallback = defaults[1] if report.language.lower().split('-')[0] == 'es' else defaults[0]
        if label != new[sid]:
            changes[sid] = SpeakerRename(before=label or fallback, after=new[sid] or fallback)
        for value in [label, *defaults]:
            if value:
                aliases[value.casefold()].add(sid)

    if not changes:
        return ReportNameUpdate(reference=current, names=[], edits=[])

    # Match longer names first, including a new full name already written out.
    # Use one pass so swapping two names never cascades into a second replacement.
    options = set(aliases) | {name.casefold() for name in new.values() if name}
    alternatives = '|'.join(map(re.escape, sorted(options, key=len, reverse=True)))
    pattern = re.compile(r'(?<!\w)(?:' + alternatives + r')(?!\w)', re.I)

    # Use the transcript editor's word/range semantics. Ignore superseded assignments.
    cited = {c.evidence_id for c in report.citations if c.kind == 'transcript'}
    def cited_rows():
        for sid in cited:
            yield from db.execute('SELECT id,start,end,words FROM segments WHERE recording_id=? AND id=?',
                                  (current.recording_id, sid))

    overrides = [OverrideView(**o) for o in latest['overrides']]
    by_segment = {}
    present = set()
    for part in project_passage_speakers(latest['turns'], overrides, cited_rows()):
        present.update(part.speaker_ids)
        if not part.has_unknown and len(part.speaker_ids) == 1:
            by_segment[part.segment_id] = part.speaker_ids[0]
    by_citation = {c.id: by_segment[c.evidence_id] for c in report.citations
                   if c.kind == 'transcript' and c.evidence_id in by_segment}
    edits = []

    def suggest(kind, index, text, ids, limit):
        if ids.isdisjoint(changes):
            return

        def replace(match):
            owners = aliases.get(match.group().casefold(), set())
            if len(owners) == 1:
                sid = next(iter(owners))
                if sid in ids and sid in changes:
                    return changes[sid].after
            return match.group()

        pieces = []
        start = 0
        for quote in _PROTECTED.finditer(text):
            pieces.extend([pattern.sub(replace, text[start:quote.start()]), quote.group()])
            start = quote.end()
        updated = ''.join(pieces) + pattern.sub(replace, text[start:])
        if updated != text and len(updated) <= limit:
            edits.append(SpeakerNameEdit(kind=kind, index=index, text=updated))

    speakers = {}
    for index, item in enumerate(report.items):
        ids = {by_citation[c] for c in item.citation_ids if c in by_citation}
        speakers[item.id] = ids
        suggest('passage', index, item.text, ids, 8192)
    for index, block in enumerate(report.blocks):
        ids = set().union(*(speakers[i] for i in block.item_ids))
        suggest('heading', index, block.title, ids, 150)
    for index, video in enumerate(report.video_references):
        suggest('caption', index, video.caption, speakers[video.item_id], 500)
    return ReportNameUpdate(reference=current, names=[v for sid, v in changes.items() if sid in present], edits=edits)


def apply_names(report, update):
    # This report was loaded from storage for this transaction. Only apply edits
    # computed from its own current, citation-backed preview.
    report.reference = update.reference
    for edit in update.edits:
        if edit.kind == 'passage':
            report.items[edit.index].text = edit.text
        elif edit.kind == 'heading':
            report.blocks[edit.index].title = edit.text
        else:
            report.video_references[edit.index].caption = edit.text
