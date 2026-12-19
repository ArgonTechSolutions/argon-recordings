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


def test_delete_preserves_billing_and_unrelated_recordings(owner_app):
    app, owner, _ = owner_app
    source = create_project(owner, "Deletion fixture")
    rid = create_finished_recording(app, owner, source)
    other = create_finished_recording(app, owner, source)
    store = app.state.store
    generation = app.state.generation
    with store.db() as db:
        jid = db.execute("SELECT id FROM jobs WHERE recording_id=?", (rid,)).fetchone()[0]
        db.execute("INSERT INTO segments VALUES('s',?,0,1,'deletefixture','[]')", (rid,))
        db.execute("INSERT INTO segment_search VALUES('deletefixture','s',?)", (rid,))
        db.execute("INSERT INTO reports VALUES('r',?,'Report','manual','{}','{}','draft',1,1,NULL)", (rid,))
        db.execute("""INSERT INTO report_generation
            (id,recording_id,requester,request,reference,state,stage,created,updated,period,reserved,cost)
            VALUES('generation',?,'author','{}','{}','completed','Done',1,1,'2026-11',0,0.75)""", (rid,))
        db.execute("""INSERT INTO ai_call_costs VALUES
            ('a','generation','2026-11','test',0.25,'completed',NULL,1),
            ('b','generation','2026-12','test',0.125,'uncertain',NULL,2)""")
        db.execute("INSERT INTO audio_call_costs VALUES('c','chunk',?,'author','2026-11','test',20,0.1,'completed')", (rid,))
        db.execute("INSERT INTO artifacts VALUES(?,'audio.wav',NULL,'audio','not-a-file')", (rid,))
        db.execute("INSERT INTO job_progress VALUES(?,'{}',1)", (jid,))
        def totals(db):
            return [generation.month_cost(db, period, requester=user)
                    for period in ('2026-11', '2026-12') for user in (None, 'author', 'other')]
        before = totals(db)
    target = store.root / 'sources' / rid
    sibling = store.root / 'sources' / other
    target.write_bytes(b'synthetic')
    sibling.write_bytes(b'keep')
    media = store.root / 'results' / jid / 'lease'
    media.mkdir(parents=True)
    (media / 'audio.wav').write_bytes(b'synthetic')
    response = owner.delete(f'/api/recordings/{rid}')
    assert response.status_code == 204, response.text
    assert not target.exists() and not media.exists()
    assert sibling.read_bytes() == b'keep'
    assert owner.get(f'/api/recordings/{rid}').status_code == 404
    assert owner.delete(f'/api/recordings/{rid}').status_code == 404
    assert owner.get(f'/api/recordings/{other}').status_code == 200
    with store.db() as db:
        assert totals(db) == pytest.approx(before)
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        for table in ('reports','segment_search','segments','artifacts','report_generation'):
            assert not db.execute(f'SELECT 1 FROM {table} WHERE recording_id=?',(rid,)).fetchone()


def test_delete_requires_owner_and_rejects_active_work(owner_app):
    app, owner, _ = owner_app
    pid = create_project(owner, 'Owner')
    rid = create_finished_recording(app, owner, pid)
    path = f'/api/recordings/{rid}'
    for role in ('viewer', 'editor'):
        with app.state.store.db() as db:
            db.execute('UPDATE memberships SET role=? WHERE project_id=?', (role,pid))
        assert owner.delete(path).status_code == 403
    with app.state.store.db() as db:
        db.execute("UPDATE memberships SET role='owner' WHERE project_id=?", (pid,))
        db.execute("UPDATE jobs SET state='running' WHERE recording_id=?", (rid,))
    assert owner.delete(path).status_code == 409
    assert owner.get(path).status_code == 200
    draft = owner.post(f'/api/projects/{pid}/recordings',json={'title':'Incomplete','filename':'file.wav'}).json()
    assert owner.delete('/api/recordings/' + draft['id']).status_code == 204


def test_deleted_media_cleanup_retries_on_restart(tmp_path, monkeypatch):
    settings = Settings(tmp_path, reserve=0)
    with TestClient(create_app(settings)) as client:
        project = create_project(client, 'Restart test')
        rid = client.post(f'/api/projects/{project}/recordings',
                          json={'title': 'Interrupted', 'filename': 'x.wav'}).json()['id']
        source = tmp_path / 'sources' / rid
        source.write_bytes(b'synthetic')
        original = type(source).unlink

        def busy(path, *args, **kwargs):
            if path == source:
                raise PermissionError("busy")
            return original(path, *args, **kwargs)

        with monkeypatch.context() as context:
            context.setattr(type(source), "unlink", busy)
            assert client.delete(f'/api/recordings/{rid}').status_code == 204
        assert source.exists()
        assert client.get(f'/api/recordings/{rid}').status_code == 404
    with TestClient(create_app(settings)) as restarted:
        assert restarted.get(f'/api/recordings/{rid}').status_code == 404
        assert not source.exists()
