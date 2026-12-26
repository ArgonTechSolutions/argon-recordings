"""Build a selection from trusted report snapshots, never client-supplied content."""
from collections import defaultdict
from typing import Literal

from fastapi import HTTPException
from pydantic import Field, ValidationError

from .contracts import Strict
from .report_contract import Report


class ProposalChange(Strict):
    id: str
    kind: Literal['item', 'media', 'title', 'structure', 'notes', 'order', 'document']
    item_ids: list[str] = Field(default_factory=list)
    block_ids: list[str] = Field(default_factory=list)


class ApplyChanges(Strict):
    expected_revision: int = Field(ge=0)
    change_ids: list[str] = Field(min_length=1, max_length=2300)


def keyed(rows):
    return {row.id: row for row in rows}


def harmonize(before, after):
    """Writer citation aliases can change or be reused for a different source."""
    after = Report.model_validate(after.model_dump())
    def key(c):
        return c.kind, c.evidence_id, c.interval.start, c.interval.end
    known = {key(c): c.id for c in before.citations}
    keyed_before = keyed(before.citations)
    taken = set(keyed_before) | set(keyed(after.citations))
    aliases, unique = {}, {}
    suffix = 0
    for c in after.citations:
        name = known.get(key(c))
        if name is None:
            name = c.id
            if name in keyed_before:
                while f'new_{suffix}' in taken:
                    suffix += 1
                name = f'new_{suffix}'
                taken.add(name)
            known[key(c)] = name
        aliases[c.id] = name
        c.id = name
        unique[name] = c
    after.citations = list(unique.values())
    for item in after.items:
        for part in (item, item.owner, item.due):
            if part:
                part.citation_ids = [aliases[c] for c in part.citation_ids]
    return after


def reordered(old, new):
    return [i for i in old if i in new] != [i for i in new if i in old]


def changes(before, after):
    """Input reports share citation aliases. Group structural dependencies by connected section."""
    old, new = keyed(before.items), keyed(after.items)
    left, right = keyed(before.blocks), keyed(after.blocks)
    ids = list(new) + [i for i in old if i not in new]
    blocks = list(right) + [i for i in left if i not in right]
    if before.scope != after.scope or before.language != after.language or not (old.keys() & new.keys() or left.keys() & right.keys()):
        return [ProposalChange(id='document', kind='document', item_ids=ids, block_ids=blocks)]
    result = []
    # Moves join the two affected blocks. A section cannot reference a removed
    # row, a non-action in a schedule, or a figure without its image.
    graph = defaultdict(set)
    citations = keyed(before.citations) | keyed(after.citations)
    def has_image(item):
        return any(citations[c].kind == 'image' for c in item.citation_ids)
    for bid in blocks:
        a, b = left.get(bid), right.get(bid)
        if (not a or not b or a.kind != b.kind or a.item_ids != b.item_ids or
                (a.kind == 'figure' and not any(has_image(old[i]) and has_image(new[i]) for i in a.item_ids))):
            # An unrelated edit to a retained table row remains selectable
            # even if this proposal also adds/removes a different row.
            retained = (set(a.item_ids) & set(b.item_ids)
                        if a and b and a.kind == b.kind and a.kind != 'figure' else set())
            node = graph['b:'+bid]
            for block in (a, b):
                for iid in block.item_ids if block else []:
                    if iid in retained:
                        continue
                    node.add('i:'+iid)
                    graph['i:'+iid].add('b:'+bid)
        elif a.title != b.title:
            result.append(ProposalChange(id='title:'+bid, kind='title', block_ids=[bid]))
    grouped = set()
    for bid in blocks:
        if 'b:'+bid not in graph:
            continue
        todo = ['b:'+bid]
        members = set()
        while todo:
            node = todo.pop()
            if node not in members:
                members.add(node)
                todo.extend(graph.pop(node, ()))
        rows = [i for i in ids if 'i:'+i in members]
        grouped.update(rows)
        result.append(ProposalChange(id='structure:'+bid, kind='structure', item_ids=rows,
                                     block_ids=[i for i in blocks if 'b:'+i in members]))
    if reordered(old,new) or reordered(left,right):
        result.append(ProposalChange(id='order', kind='order'))
    clips = [defaultdict(list), defaultdict(list)]
    for report, index in ((before,0),(after,1)):
        for video in report.video_references:
            clips[index][video.item_id].append(video)
    figures = {iid for block in before.blocks if block.kind == 'figure' for iid in block.item_ids}
    def sources(item, kind):
        return [c for c in item.citation_ids if citations[c].kind == kind]

    def comparable(item):
        return item.model_copy(update={'citation_ids': sorted(item.citation_ids)})

    for iid in ids:
        if iid in grouped:
            continue
        a,b = old.get(iid),new.get(iid)
        if a and b and comparable(a) == comparable(b) and clips[0][iid] == clips[1][iid]:
            continue
        if a and b:
            x,y = sources(a,'image'),sources(b,'image')
            media_changed = x != y or clips[0][iid] != clips[1][iid]
            speech = sources(a,'transcript'), sources(b,'transcript')
            if media_changed and not (a.visual_observation or b.visual_observation) and (
                    (x and y) or (iid not in figures and all(speech))):
                result.append(ProposalChange(id='media:'+iid, kind='media', item_ids=[iid]))
                if a.model_copy(update={'citation_ids':speech[0]}) == b.model_copy(update={'citation_ids':speech[1]}):
                    continue
        result.append(ProposalChange(id='item:'+iid, kind='item', item_ids=[iid]))
    if (before.coverage,before.limitations) != (after.coverage,after.limitations):
        result.append(ProposalChange(id='notes', kind='notes'))
    return result


def merge_rows(old, new, chosen, reorder):
    # Insert additions beside their proposed neighbours without moving the
    # retained rows unless the user also selected the order change.
    rows = {i:v for i,v in old.items() if i not in chosen}
    rows.update({i:v for i,v in new.items() if i in chosen})
    primary, secondary = (new, old) if reorder else (old, new)
    inserts = defaultdict(list)
    anchor = None
    for i in secondary:
        if i in rows:
            if i in primary:
                anchor = i
            else:
                inserts[anchor].append(rows[i])
    merged = inserts[None]
    for i in primary:
        if i in rows:
            merged.extend([rows[i], *inserts[i]])
    return merged


def apply_selection(before, proposed, selected):
    after = harmonize(before, proposed)
    plan = changes(before, after)
    available = {c.id for c in plan}
    if not selected or len(set(selected)) != len(selected) or not set(selected) <= available:
        raise HTTPException(409, 'The selected changes are no longer available')
    if set(selected) == available:
        return proposed, True
    chosen = [c for c in plan if c.id in selected]
    blocks = {i for c in chosen for i in c.block_ids}
    items = {i for c in chosen if c.kind != 'media' for i in c.item_ids}
    old,new = keyed(before.items),keyed(after.items)
    citations = keyed(before.citations) | keyed(after.citations)
    media = {i for c in plan if c.kind == 'media' for i in c.item_ids}
    use_media = (items - media) | {i for i in media if 'media:'+i in selected}
    order = 'order' in selected
    rows = merge_rows(old, new, items, order)
    for n, row in enumerate(rows):
        if row.id in media:
            visual = new[row.id] if row.id in use_media else old[row.id]
            refs = [i for i in row.citation_ids if citations[i].kind == 'transcript']
            refs.extend(i for i in visual.citation_ids if citations[i].kind == 'image')
            rows[n] = row.model_copy(update={'citation_ids':refs})
    used = {i for row in rows for i in row.citation_ids}
    notes = after if 'notes' in selected else before
    try:
        merged = Report(template_version=max(before.template_version, after.template_version),
            reference=after.reference, language=before.language, scope=before.scope,
            coverage=notes.coverage, limitations=notes.limitations, items=rows,
            blocks=merge_rows(keyed(before.blocks),keyed(after.blocks),blocks,order),
            citations=[c for i,c in citations.items() if i in used],
            video_references=[v for v in before.video_references if v.item_id not in use_media] +
                             [v for v in after.video_references if v.item_id in use_media])
        return Report.model_validate(merged.model_dump()), False
    except ValidationError:
        raise HTTPException(422, 'These changes must be applied together') from None
