from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)


class ProjectCreate(Strict):
    name: str = Field(min_length=1, max_length=100, pattern=r'\S')


class Project(Strict):
    id: str
    name: str
    created: float
    recording_count: int = 0
    role: Literal['owner', 'editor', 'viewer'] = 'owner'
    archived: bool = False


class RecordingRename(Strict):
    title: str = Field(min_length=1, max_length=150, pattern=r'\S')


class RecordingMove(Strict):
    project_id: str = Field(pattern=r'^[a-f0-9]{32}$')


class DeviceWord(Strict):
    start: float = Field(ge=0)
    end: float = Field(ge=0)
    word: str = Field(max_length=200)
    probability: float | None = Field(default=None, ge=0, le=1)

    @model_validator(mode='after')
    def ordered(self):
        if self.end < self.start:
            raise ValueError('Invalid device word interval')
        return self


class DeviceSegment(Strict):
    start: float = Field(ge=0)
    end: float = Field(ge=0)
    text: str = Field(min_length=1, max_length=8192)
    words: list[DeviceWord] = Field(default_factory=list, max_length=1000)

    @model_validator(mode='after')
    def ordered(self):
        if self.end < self.start or any(w.start < a.start for a, w in zip(self.words, self.words[1:])) or any(w.start < self.start - .1 or w.end > self.end + .1 for w in self.words):
            raise ValueError('Invalid device segment or word interval')
        return self


class RecordingCreate(Strict):
    title: str = Field(min_length=1, max_length=150, pattern=r'\S')
    filename: str = Field(min_length=1, max_length=255)
    language: Literal['es', 'en', 'auto'] = 'auto'
    priority: Literal['normal', 'urgent'] = 'normal'
    transcription_provider: Literal['local', 'openai', 'device'] = 'local'
    diarize: bool = False
    device_segments: list[DeviceSegment] = Field(default_factory=list, max_length=40000)

    @model_validator(mode='after')
    def device_transcript(self):
        if self.transcription_provider == 'device':
            if self.diarize:
                raise ValueError('Device transcription does not support diarization')
            if any(b.start < a.start for a, b in zip(self.device_segments, self.device_segments[1:])):
                raise ValueError('Device segments must be time ordered')
            if sum(len(s.text) + sum(len(w.word) for w in s.words) for s in self.device_segments) > 8 * 1024 * 1024:
                raise ValueError('Device transcript exceeds the supported size')
        elif self.device_segments:
            raise ValueError('Device segments require the device transcription provider')
        return self


class TranscriptionProgress(Strict):
    audio_processed_seconds: float = Field(ge=0)
    audio_total_seconds: float = Field(gt=0)
    passages: int = Field(ge=0)
    elapsed_seconds: float = Field(ge=0)
    eta_seconds: float | None = Field(default=None, ge=0)

    @model_validator(mode='after')
    def within_duration(self):
        if self.audio_processed_seconds > self.audio_total_seconds:
            raise ValueError('Processed audio exceeds total duration')
        return self


class Job(Strict):
    id: str
    state: str
    progress: float
    stage: str
    transcription: TranscriptionProgress | None = None
    updated_at: float | None = None


class Artifact(Strict):
    name: str
    kind: Literal['audio', 'frame']
    time: float | None = None
    url: str


class EnrichmentJob(Strict):
    id: str
    state: Literal['queued', 'running', 'completed', 'failed', 'cancelled']
    progress: float = Field(ge=0, le=1)
    error: str | None


class EvidenceVersions(Strict):
    transcript: int = Field(default=0, ge=0)
    speakers: int = Field(default=0, ge=0)
    annotations: int = Field(default=0, ge=0)
    extraction: int = Field(default=0, ge=0)


class Recording(Strict):
    id: str
    project_id: str
    title: str
    filename: str
    language: str
    transcription_provider: Literal['local', 'openai', 'device'] = 'local'
    diarize: bool = False
    has_video: bool | None = None
    has_audio: bool | None = None
    status: str
    bytes: int
    source_available: bool = True
    sha256: str | None
    duration: float | None
    error: str | None
    created: float
    job: Job | None = None
    artifacts: list[Artifact] = []
    speaker_job: EnrichmentJob | None = None
    visual_job: EnrichmentJob | None = None
    analysis_job: EnrichmentJob | None = None
    evidence_versions: EvidenceVersions | None = None
    report_revision: int = Field(default=0,ge=0)


class Word(Strict):
    start: float = Field(ge=0)
    end: float = Field(ge=0)
    word: str = Field(max_length=200)
    probability: float | None = Field(default=None, ge=0, le=1)


class Segment(Strict):
    start: float = Field(ge=0)
    end: float = Field(ge=0)
    text: str = Field(min_length=1, max_length=8192)
    words: list[Word] = Field(default_factory=list, max_length=1000)

    @model_validator(mode='after')
    def ordered(self):
        if self.end < self.start or any(w.end < w.start or w.start < self.start - .1 or w.end > self.end + .1 for w in self.words):
            raise ValueError('Invalid segment or word interval')
        return self


class TranscriptSegment(Segment):
    id: str


class Transcript(Strict):
    recording_id: str
    segments: list[TranscriptSegment]


class ClaimRequest(Strict):
    worker: str = Field(min_length=1, max_length=64)


class Heartbeat(Strict):
    progress: float = Field(ge=0, le=1)
    stage: str = Field(min_length=1, max_length=80)
    transcription: TranscriptionProgress | None = None


class ArtifactInput(Strict):
    name: str = Field(pattern=r'^(audio\.wav|frame-[0-9]{4}\.jpg)$')
    kind: Literal['audio', 'frame']
    time: float | None = Field(default=None, ge=0)


class Completion(Strict):
    duration: float = Field(gt=0)
    segments: list[Segment] = Field(max_length=100000)
    artifacts: list[ArtifactInput] = Field(max_length=257)

    @model_validator(mode='after')
    def valid(self):
        if any(s.end > self.duration + .1 for s in self.segments):
            raise ValueError('Segment exceeds recording duration')
        if any(b.start < a.start for a, b in zip(self.segments, self.segments[1:])):
            raise ValueError('Segments must be time ordered')
        names = [a.name for a in self.artifacts]
        if len(set(names)) != len(names) or names.count('audio.wav') != 1:
            raise ValueError('One audio artifact and unique names required')
        for a in self.artifacts:
            if (a.name == 'audio.wav') != (a.kind == 'audio'):
                raise ValueError('Artifact type/name mismatch')
            if a.kind == 'frame' and (a.time is None or a.time > self.duration):
                raise ValueError('Invalid frame time')
        return self


class Failure(Strict):
    message: str = Field(min_length=1, max_length=500)


class LibraryHit(Strict):
    project_id: str
    recording_id: str
    title: str
    start: float | None
    excerpt: str | None


class SearchHit(Strict):
    recording_id: str
    title: str
    start: float
    end: float
    text: str


class CorrectionCandidates(Strict):
    segment_id: str
    phrase: str = Field(min_length=1, max_length=150, pattern=r'\S')
    hint: str = Field(min_length=1, max_length=300, pattern=r'\S')


class CorrectionCreate(CorrectionCandidates):
    segment_ids: list[str] = Field(min_length=1, max_length=10)


class RetranscriptionRequest(Strict):
    language: Literal['auto', 'es', 'en'] = 'auto'
    provider: Literal['local', 'openai'] = 'local'
    confirm_openai_charges: bool = False
    start: float = Field(default=0, ge=0, allow_inf_nan=False)
    end: float | None = Field(default=None, gt=0, allow_inf_nan=False)


class RetranscriptionReview(Strict):
    # Empty selection discards the entire request, including in-flight work.
    accept: list[str] = Field(max_length=100000)


class CorrectionCompletion(Strict):
    segments: list[Segment] = Field(min_length=1, max_length=100)


class CorrectionCandidateHit(Strict):
    id: str
    start: float
    end: float
    text: str
    score: float


class CorrectionView(Strict):
    id: str
    batch_id: str | None = None
    requested_language: Literal['auto', 'es', 'en'] | None = None
    provider: Literal['local', 'openai'] = 'local'
    segment_id: str
    original: str
    hint: str
    state: str
    proposal: list[Segment] | None
    error: str | None
    start: float
    end: float
