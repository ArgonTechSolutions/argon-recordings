import re
from urllib.parse import urlsplit


def https_origin(value):
    if not isinstance(value, str) or re.search(r'[\s\\\x00-\x1f]',value):
        raise ValueError('Configure an HTTPS origin without credentials or a path')
    url = urlsplit(value)
    if (url.scheme != 'https' or not url.hostname or url.username is not None or url.password is not None
            or url.path not in ('','/') or url.query or url.fragment or url.port == 0):
        raise ValueError('Configure an HTTPS origin without credentials or a path')
    return 'https://' + url.netloc.lower()


def configuration(options, home, mode):
    if not options:
        return {}
    if mode == 'worker' or not {'origin','media_origin','key_file'} <= options.keys():
        raise ValueError('meeting_bot requires coordinator or local mode, origin, media_origin and key_file')
    key = options['key_file']
    if not isinstance(key,str) or not key.strip() or any(c in str(home/key) for c in ':,\x00\n\r'):
        raise ValueError('meeting_bot.key_file must be a safe local path')
    result = {k:https_origin(options[k]) for k in ('origin','media_origin')}
    result['provider'] = options.get('provider','attendee-google-meet')
    if result['provider'] != 'attendee-google-meet':
        raise ValueError('Unknown meeting participant provider')
    if 'use_login' in options:
        if type(options['use_login']) is not bool:
            raise ValueError('meeting_bot.use_login must be true or false')
        result['use_login'] = str(options['use_login']).lower()
    result['key_file'] = home/key
    calendar = {'calendar_id','project_id','invite_address','organizer'}
    if calendar & options.keys():
        if (not calendar <= options.keys() or not all(isinstance(options[k],str) for k in calendar)
                or not re.fullmatch(r'cal_[A-Za-z0-9_-]{1,128}',options['calendar_id'])
                or not re.fullmatch('[a-f0-9]{32}',options['project_id'])
                or any(not re.fullmatch(r'[^\s@,]+@[^\s@,]+',options[k]) for k in ('invite_address','organizer'))):
            raise ValueError('Meeting invitations require calendar_id, project_id, invite_address and organizer')
        result.update({k:options[k] for k in calendar})
    return result
