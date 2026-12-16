"""Project transfers preserve recording-owned data and project access boundaries."""
from fastapi.testclient import TestClient
import pytest

from argon_recordings.api import Settings, create_app
from argon_recordings.store import identity

PASSWORD = "correct horse battery staple"


@pytest.fixture
def owner_app(tmp_path):
    app = create_app(Settings(tmp_path, auth_mode="accounts", reserve=0))
    with TestClient(app, base_url="http://localhost:8787") as client:
        manager = app.state.accounts
        manager.bootstrap("owner@example.com", "Owner", PASSWORD)
        session = client.get("/api/auth/session").json()
        login = client.post(
            "/api/auth/login",
            json={"email": "owner@example.com", "password": PASSWORD},
            headers={"X-CSRF-Token": session["csrf"]},
        )
        assert login.status_code == 200
        client.headers.update(
            {"X-CSRF-Token": client.get("/api/auth/session").json()["csrf"]}
        )
        yield app, client, manager


def create_project(client, name):
    response = client.post("/api/projects", json={"name": name})
    assert response.status_code == 201
    return response.json()["id"]


def create_finished_recording(app, client, project_id):
    response = client.post(
        f"/api/projects/{project_id}/recordings",
        json={"title": "Transfer fixture", "filename": "fixture.wav"},
    )
    assert response.status_code == 201
    recording = response.json()
    with app.state.store.db() as db:
        db.execute("UPDATE recordings SET status='ready' WHERE id=?", (recording["id"],))
        db.execute("UPDATE jobs SET state='completed' WHERE recording_id=?", (recording["id"],))
    return recording["id"]


def test_move_preserves_data_updates_project_views_and_respects_agent_grants(owner_app):
    app, owner, _ = owner_app
    source = create_project(owner, "Source")
    destination = create_project(owner, "Destination")
    rid = create_finished_recording(app, owner, source)
    with app.state.store.db() as db:
        db.execute(
            "INSERT INTO segments VALUES(?,?,?,?,?,?)",
            ("segment-id", rid, 0, 1, "Transfer search fixture", "[]"),
        )
        db.execute(
            "INSERT INTO segment_search(text,segment_id,recording_id) VALUES(?,?,?)",
            ("Transfer search fixture", "segment-id", rid),
        )
        db.execute(
            "INSERT INTO reports VALUES(?,?,?,?,?,?,?,?,?,?)",
            ("report-id", rid, "Report", "manual", "{}", "{}", "draft", 1, 1, None),
        )

    issued = owner.post(
        "/api/auth/agent-grants",
        json={"label": "Source-only grant", "project_ids": [source]},
    )
    assert issued.status_code == 200
    grant_token = issued.json()["token"]
    agent_headers = {"Authorization": f"Bearer {grant_token}"}
    assert owner.get(f"/api/agent/recordings/{rid}", headers=agent_headers).status_code == 200

    notifications = []
    notify = app.state.store.on_commit
    app.state.store.on_commit = lambda: (notifications.append(True), notify())
    moved = owner.post(
        f"/api/recordings/{rid}/move", json={"project_id": destination}
    )
    assert moved.status_code == 200, moved.text
    assert moved.json()["project_id"] == destination
    assert notifications

    assert owner.get(f"/api/projects/{source}/recordings").json() == []
    assert [row["id"] for row in owner.get(f"/api/projects/{destination}/recordings").json()] == [rid]
    assert owner.get(f"/api/search?project_id={source}&q=Transfer&mode=keyword").json() == []
    assert owner.get(f"/api/search?project_id={destination}&q=Transfer&mode=keyword").json()
    assert owner.get(f"/api/agent/recordings/{rid}", headers=agent_headers).status_code == 404
    assert owner.get(
        f"/api/agent/projects/{source}/recordings", headers=agent_headers
    ).json()["items"] == []
    assert owner.get(
        f"/api/agent/projects/{destination}/recordings", headers=agent_headers
    ).status_code == 404
    with app.state.store.db() as db:
        assert db.execute("SELECT text FROM segments WHERE recording_id=?", (rid,)).fetchone()[0] == "Transfer search fixture"
        assert db.execute("SELECT id FROM reports WHERE recording_id=?", (rid,)).fetchone()[0] == "report-id"


def test_move_requires_source_owner_and_destination_editor(owner_app):
    app, owner, manager = owner_app
    source = create_project(owner, "Source")
    destination = create_project(owner, "Destination")
    rid = create_finished_recording(app, owner, source)
    with manager.store.db() as db:
        owner_id = db.execute("SELECT id FROM users WHERE email='owner@example.com'").fetchone()[0]
        guest_id = identity()
        db.execute(
            "INSERT INTO users(id,email,name,password,admin,disabled,created) VALUES(?,?,?,?,0,0,0)",
            (guest_id, "editor@example.com", "Editor", manager.hash_password(PASSWORD)),
        )
        db.execute("INSERT INTO memberships VALUES(?,?,'editor')", (source, guest_id))
        db.execute("INSERT INTO memberships VALUES(?,?,'editor')", (destination, guest_id))
        db.execute("UPDATE memberships SET role='viewer' WHERE project_id=? AND user_id=?", (destination, owner_id))

    guest = TestClient(app, base_url="http://localhost:8787")
    try:
        csrf = guest.get("/api/auth/session").json()["csrf"]
        signed_in = guest.post(
            "/api/auth/login",
            json={"email": "editor@example.com", "password": PASSWORD},
            headers={"X-CSRF-Token": csrf},
        )
        assert signed_in.status_code == 200
        guest.headers.update(
            {"X-CSRF-Token": guest.get("/api/auth/session").json()["csrf"]}
        )
        assert guest.post(
            f"/api/recordings/{rid}/move", json={"project_id": destination}
        ).status_code == 403

        denied = owner.post(
            f"/api/recordings/{rid}/move", json={"project_id": destination}
        )
        assert denied.status_code == 403
        with manager.store.db() as db:
            db.execute(
                "DELETE FROM memberships WHERE project_id=? AND user_id=(SELECT id FROM users WHERE email='owner@example.com')",
                (destination,),
            )
        hidden = owner.post(
            f"/api/recordings/{rid}/move", json={"project_id": destination}
        )
        assert hidden.status_code == 404
        assert owner.get(f"/api/recordings/{rid}").json()["project_id"] == source
    finally:
        guest.close()


@pytest.mark.parametrize(
    ("table", "insert_sql", "params"),
    [
        (
            "report_generation",
            "INSERT INTO report_generation(id,recording_id,request,reference,state,stage,created,updated,period,reserved) VALUES(?,?, '{}','{}','queued','Queued',0,0,'2026-12',0)",
            ("active-report",),
        ),
        (
            "diarization_jobs",
            "INSERT INTO diarization_jobs(id,recording_id,reference,options,cache_key,state,created,model) VALUES(?,?,'{}','{}',?,'queued',0,'model')",
            ("active-diarization",),
        ),
        (
            "visual_jobs",
            "INSERT INTO visual_jobs(id,recording_id,source_sha256,recipe,cache_key,state,created) VALUES(?,?,'sha','{}',?,'queued',0)",
            ("active-visual",),
        ),
        (
            "analysis_jobs",
            "INSERT INTO analysis_jobs(id,recording_id,source_sha256,interval,cache_key,state,created) VALUES(?,?,'sha','{}',?,'queued',0)",
            ("active-analysis",),
        ),
    ],
)
def test_move_rejects_active_derived_work(owner_app, table, insert_sql, params):
    app, owner, _ = owner_app
    source = create_project(owner, "Source")
    destination = create_project(owner, "Destination")
    rid = create_finished_recording(app, owner, source)
    with app.state.store.db() as db:
        values = (params[0], rid, identity()) if len(params) == 1 and table != "report_generation" else (params[0], rid)
        db.execute(insert_sql, values)
    response = owner.post(
        f"/api/recordings/{rid}/move", json={"project_id": destination}
    )
    assert response.status_code == 409, response.text


def test_move_rejects_transcription_in_progress_and_invalid_destinations(owner_app):
    app, owner, _ = owner_app
    source = create_project(owner, "Source")
    destination = create_project(owner, "Destination")
    response = owner.post(
        f"/api/projects/{source}/recordings",
        json={"title": "Uploading", "filename": "upload.wav"},
    )
    rid = response.json()["id"]
    assert owner.post(
        f"/api/recordings/{rid}/move", json={"project_id": destination}
    ).status_code == 409
    assert owner.post(
        f"/api/recordings/{rid}/move", json={"project_id": "f" * 32}
    ).status_code == 404
    assert owner.post(
        f"/api/recordings/{rid}/move", json={"project_id": "invalid"}
    ).status_code == 422


def test_move_rejects_active_correction(owner_app):
    app, owner, _ = owner_app
    source = create_project(owner, "Source")
    destination = create_project(owner, "Destination")
    rid = create_finished_recording(app, owner, source)
    with app.state.store.db() as db:
        db.execute(
            "INSERT INTO segments VALUES(?,?,?,?,?,?)",
            ("correction-segment", rid, 0, 1, "Original", "[]"),
        )
        db.execute(
            "INSERT INTO corrections(id,recording_id,segment_id,original,hint,state,created) "
            "VALUES(?,?,?,'Original','Fix this','running',0)",
            ("active-correction", rid, "correction-segment"),
        )
    response = owner.post(
        f"/api/recordings/{rid}/move", json={"project_id": destination}
    )
    assert response.status_code == 409
