"""A local stand-in for a Supabase project, for integration tests.

Serves the website, forwards /rest/v1/* to a real PostgREST running the real
schema, and fakes just enough of Supabase Auth (/auth/v1/otp and /verify) to
sign in: the code is always 123456 and the session is a JWT signed with the
same secret PostgREST checks. Nothing here is used in production.

  python3 fake_supabase.py <site_dir> <port> <postgrest_url> <jwt_secret>
"""
import base64, hashlib, hmac, json, sys, time, urllib.error, urllib.request, uuid
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from functools import partial

SITE, PORT, POSTGREST, SECRET = sys.argv[1], int(sys.argv[2]), sys.argv[3].rstrip('/'), sys.argv[4]


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode()


def jwt(claims):
    head = b64(json.dumps({'alg': 'HS256', 'typ': 'JWT'}).encode())
    body = b64(json.dumps(claims).encode())
    sig = hmac.new(SECRET.encode(), f'{head}.{body}'.encode(), hashlib.sha256).digest()
    return f'{head}.{body}.{b64(sig)}'


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _json(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return self.rfile.read(n) if n else b''

    def _proxy(self, method):
        url = POSTGREST + self.path[len('/rest/v1'):]
        headers = {k: v for k, v in self.headers.items() if k.lower() in (
            'authorization', 'content-type', 'accept', 'prefer', 'range', 'content-profile', 'accept-profile')}
        req = urllib.request.Request(url, data=self._body() if method != 'GET' else None, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req) as res:
                status, data, ctype = res.status, res.read(), res.headers.get('Content-Type', 'application/json')
        except urllib.error.HTTPError as e:
            status, data, ctype = e.code, e.read(), e.headers.get('Content-Type', 'application/json')
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _auth(self):
        body = json.loads(self._body() or b'{}')
        if self.path.startswith('/auth/v1/otp'):
            return self._json(200, {})
        if self.path.startswith('/auth/v1/verify'):
            if body.get('token') != '123456':
                return self._json(403, {'code': 'otp_expired', 'error_code': 'otp_expired',
                                        'msg': 'Token has expired or is invalid'})
            email = body['email']
            now = int(time.time())
            user = {'id': str(uuid.uuid5(uuid.NAMESPACE_URL, email)), 'aud': 'authenticated', 'role': 'authenticated',
                    'email': email, 'app_metadata': {}, 'user_metadata': {}, 'created_at': '2026-01-01T00:00:00Z'}
            token = jwt({'sub': user['id'], 'role': 'authenticated', 'aud': 'authenticated', 'email': email,
                         'iat': now, 'exp': now + 3600})
            return self._json(200, {'access_token': token, 'token_type': 'bearer', 'expires_in': 3600,
                                    'expires_at': now + 3600, 'refresh_token': 'test-refresh', 'user': user})
        if self.path.startswith('/auth/v1/logout'):
            self.send_response(204)
            self.end_headers()
            return
        return self._json(404, {'msg': 'not faked'})

    def do_GET(self):
        if self.path.startswith('/rest/v1'):
            return self._proxy('GET')
        return super().do_GET()

    def do_POST(self):
        if self.path.startswith('/rest/v1'):
            return self._proxy('POST')
        if self.path.startswith('/auth/v1'):
            return self._auth()
        self._json(404, {})

    def do_PATCH(self):
        return self._proxy('PATCH')

    def do_DELETE(self):
        return self._proxy('DELETE')


ThreadingHTTPServer(('127.0.0.1', PORT), partial(Handler, directory=SITE)).serve_forever()
