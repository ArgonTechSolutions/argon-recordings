from test_accounts import invited, login, team
from test_workflow import client, project, upload


def test_project_storage_archive_restore_and_source_cleanup(client):
    pid = project(client)
    rid = upload(client, pid, b'original-source')
    store = client.app.state.store
    source = store.root / 'sources' / rid
    with store.db() as db:
        db.execute("UPDATE recordings SET status='ready',has_audio=1,has_video=0 WHERE id=?", (rid,))
        artifact_dir = store.root / 'results' / 'fixture-job'
        artifact_dir.mkdir(parents=True)
        audio = artifact_dir / 'audio.wav'
        audio.write_bytes(b'processed-audio')
        db.execute("INSERT INTO artifacts VALUES(?,?,?,?,?)", (rid, 'audio.wav', None, 'audio', str(audio)))
        job_id = db.execute('SELECT id FROM jobs WHERE recording_id=?', (rid,)).fetchone()[0]
        db.execute("UPDATE jobs SET state='completed' WHERE id=?", (job_id,))
        db.execute('INSERT INTO artifacts VALUES(?,?,?,?,?)', (rid, 'frame-0000.jpg', 0, 'frame', str(audio)))
        (store.root / 'results' / job_id).mkdir(parents=True)
        (store.root / 'results' / job_id / 'chunk-0000.wav').write_bytes(b'chunk-data')

    response = client.get('/api/account/storage')
    assert response.status_code == 200
    item = response.json()['projects'][0]
    assert item['project_id'] == pid and item['role'] == 'owner'
    assert item['source_bytes'] == len(b'original-source')
    assert item['bytes_used'] == len(b'original-source') + len(b'processed-audio') + len(b'chunk-data')

    removed = client.delete(f'/api/recordings/{rid}/source')
    assert removed.status_code == 200 and removed.json()['bytes_freed'] == len(b'original-source')
    assert not source.exists()
    recording = client.get(f'/api/recordings/{rid}').json()
    assert not recording['source_available'] and recording['has_audio'] is True
    assert client.get(f'/api/recordings/{rid}/transcript').status_code == 200

    archived = client.patch(f'/api/projects/{pid}', json={'archived': True})
    assert archived.status_code == 200
    assert client.get('/api/projects').json() == []
    assert client.get('/api/projects?include_archived=true').json()[0]['archived'] is True
    assert client.get('/api/account/storage').json()['projects'][0]['archived'] is True
    assert client.patch(f'/api/projects/{pid}', json={'archived': False}).status_code == 200
    assert client.get('/api/projects').json()[0]['archived'] is False


def test_source_cleanup_rejects_incomplete_visual_retention(client):
    pid = project(client)
    rid = upload(client, pid)
    with client.app.state.store.db() as db:
        db.execute("UPDATE recordings SET status='ready',has_audio=0,has_video=1 WHERE id=?", (rid,))
        db.execute("UPDATE jobs SET state='completed' WHERE recording_id=?", (rid,))
    response = client.delete(f'/api/recordings/{rid}/source')
    assert response.status_code == 409
    assert (client.app.state.store.root / 'sources' / rid).exists()


def test_account_storage_archive_and_source_permissions(team):
    app, owner, manager, owner_id = team
    owner_headers = login(owner)
    pid = owner.post('/api/projects', json={'name': 'Storage permissions'}, headers=owner_headers).json()['id']
    rid = owner.post(f'/api/projects/{pid}/recordings', headers=owner_headers,
                     json={'title': 'Private source', 'filename': 'private.wav'}).json()['id']
    assert owner.put(f'/api/recordings/{rid}/source', content=b'private source', headers=owner_headers).status_code == 200
    viewer, viewer_headers = invited(app, manager, owner_id, 'viewer@example.com')
    assert viewer.get('/api/library?q=private').json()==[]
    assert viewer.get('/api/account/storage').json()['projects'] == []
    assert viewer.get(f'/api/projects/{pid}/storage').status_code == 404
    assert owner.put(f'/api/projects/{pid}/members', json={'email':'viewer@example.com','role':'viewer'}, headers=owner_headers).status_code == 200
    assert viewer.get('/api/library?q=private').json()[0]['recording_id']==rid
    assert viewer.get('/api/account/storage').status_code == 200
    assert viewer.get(f'/api/projects/{pid}/storage').status_code == 200
    assert viewer.patch(f'/api/projects/{pid}', json={'archived': True}, headers=viewer_headers).status_code == 403
    assert viewer.delete(f'/api/recordings/{rid}/source', headers=viewer_headers).status_code == 403
    assert owner.patch(f'/api/projects/{pid}', json={'archived': True}, headers=owner_headers).status_code == 200
    assert owner.get('/api/account/storage').json()['bytes_used'] == len(b'private source')
    assert viewer.get('/api/library').json()==[]
    assert viewer.get('/api/account/storage').json()['projects'][0]['role'] == 'viewer'
    assert owner.get('/api/projects').json() == []
    assert owner.get('/api/projects?include_archived=true').json()[0]['archived'] is True
    assert owner.patch(f'/api/projects/{pid}', json={'archived': False}, headers=owner_headers).status_code == 200
    assert owner.get('/api/projects').json()[0]['archived'] is False
