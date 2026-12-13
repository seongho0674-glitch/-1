const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const port = Number(process.env.PORT || 3000);
const dataDirectory = path.join(root, 'data');
const dataPath = path.join(dataDirectory, 'reading-data.json');
const adminSessions = new Map();

function loadLocalEnv() {
  try {
    const content = fs.readFileSync(path.join(root, '.env'), 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match && !process.env[match[1]]) {
        process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
      }
    }
  } catch {}
}

loadLocalEnv();

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function localDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(date);
}

function readStore() {
  try {
    const value = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    return value && typeof value.days === 'object' ? value : { days: {} };
  } catch {
    return { days: {} };
  }
}

function writeStore(store) {
  fs.mkdirSync(dataDirectory, { recursive: true });
  const temporaryPath = `${dataPath}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(store, null, 2));
  fs.renameSync(temporaryPath, dataPath);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 12_000) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch { reject(new Error('INVALID_JSON')); }
    });
    req.on('error', reject);
  });
}

function getDay(store, dayKey) {
  if (!store.days[dayKey]) store.days[dayKey] = { entries: [], votedDevices: [] };
  return store.days[dayKey];
}

function publicEntry(entry, day, voterId) {
  return {
    id: entry.id,
    sentence: entry.sentence,
    feedback: entry.feedback,
    createdAt: entry.createdAt,
    votes: entry.votes.length,
    voted: day.votedDevices.includes(voterId)
  };
}

function winnerFor(day) {
  if (!day?.entries?.length) return null;
  return [...day.entries].sort((a, b) => b.votes.length - a.votes.length || a.createdAt.localeCompare(b.createdAt))[0];
}

function isAdmin(req) {
  const token = req.headers['x-admin-token'];
  return typeof token === 'string' && adminSessions.has(token);
}

async function handleApi(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/day') {
    const url = new URL(req.url, 'http://localhost');
    const dayKey = url.searchParams.get('date') || '';
    const parsedDate = new Date(`${dayKey}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== dayKey) {
      return sendJson(res, 400, { error: 'INVALID_DATE' });
    }
    if (dayKey > localDateKey()) return sendJson(res, 400, { error: 'FUTURE_DATE' });
    const store = readStore();
    const day = store.days[dayKey] || { entries: [], votedDevices: [] };
    const voterId = url.searchParams.get('voterId') || '';
    const winner = winnerFor(day);
    return sendJson(res, 200, {
      date: dayKey,
      isToday: dayKey === localDateKey(),
      entries: day.entries.map((entry) => publicEntry(entry, day, voterId)),
      winner: winner ? { sentence: winner.sentence, votes: winner.votes.length } : null,
      hasVoted: day.votedDevices.includes(voterId)
    });
  }

  if (req.method === 'GET' && pathname === '/api/today') {
    const store = readStore();
    const dayKey = localDateKey();
    const day = getDay(store, dayKey);
    const voterId = new URL(req.url, 'http://localhost').searchParams.get('voterId') || '';
    const winner = winnerFor(day);
    return sendJson(res, 200, {
      date: dayKey,
      entries: day.entries.map((entry) => publicEntry(entry, day, voterId)),
      winner: winner ? { sentence: winner.sentence, votes: winner.votes.length } : null,
      hasVoted: day.votedDevices.includes(voterId)
    });
  }

  if (req.method === 'POST' && pathname === '/api/entries') {
    try {
      const { sentence, feedback } = await readBody(req);
      if (typeof sentence !== 'string' || !sentence.trim() || sentence.trim().length > 300) {
        return sendJson(res, 400, { error: 'INVALID_SENTENCE' });
      }
      const store = readStore();
      const dayKey = localDateKey();
      const day = getDay(store, dayKey);
      const normalized = sentence.trim();
      const duplicate = day.entries.find((entry) => entry.sentence.toLocaleLowerCase() === normalized.toLocaleLowerCase());
      if (duplicate) return sendJson(res, 409, { error: 'DUPLICATE_ENTRY' });
      const entry = {
        id: require('node:crypto').randomUUID(),
        sentence: normalized,
        feedback: typeof feedback === 'string' ? feedback.slice(0, 500) : '',
        createdAt: new Date().toISOString(),
        votes: []
      };
      day.entries.push(entry);
      writeStore(store);
      return sendJson(res, 201, { entry: publicEntry(entry, day, '') });
    } catch {
      return sendJson(res, 400, { error: 'INVALID_REQUEST' });
    }
  }

  if (req.method === 'POST' && pathname === '/api/vote') {
    try {
      const { entryId, voterId } = await readBody(req);
      if (typeof voterId !== 'string' || voterId.length < 12 || voterId.length > 100) {
        return sendJson(res, 400, { error: 'INVALID_VOTER' });
      }
      const store = readStore();
      const dayKey = localDateKey();
      const day = getDay(store, dayKey);
      if (day.votedDevices.includes(voterId)) return sendJson(res, 409, { error: 'ALREADY_VOTED' });
      const entry = day.entries.find((item) => item.id === entryId);
      if (!entry) return sendJson(res, 404, { error: 'ENTRY_NOT_FOUND' });
      entry.votes.push(voterId);
      day.votedDevices.push(voterId);
      writeStore(store);
      const winner = winnerFor(day);
      return sendJson(res, 200, {
        entries: day.entries.map((item) => publicEntry(item, day, voterId)),
        winner: winner ? { sentence: winner.sentence, votes: winner.votes.length } : null
      });
    } catch {
      return sendJson(res, 400, { error: 'INVALID_REQUEST' });
    }
  }

  if (req.method === 'POST' && pathname === '/api/admin/login') {
    if (!process.env.ADMIN_PASSWORD) return sendJson(res, 503, { error: 'ADMIN_PASSWORD_MISSING' });
    try {
      const { password } = await readBody(req);
      const supplied = Buffer.from(String(password || ''));
      const expected = Buffer.from(process.env.ADMIN_PASSWORD);
      const crypto = require('node:crypto');
      if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
        return sendJson(res, 401, { error: 'INVALID_PASSWORD' });
      }
      const token = crypto.randomBytes(32).toString('hex');
      adminSessions.set(token, Date.now() + 8 * 60 * 60 * 1000);
      return sendJson(res, 200, { token });
    } catch {
      return sendJson(res, 400, { error: 'INVALID_REQUEST' });
    }
  }

  if (req.method === 'GET' && pathname === '/api/admin/history') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'ADMIN_LOGIN_REQUIRED' });
    const token = req.headers['x-admin-token'];
    if (adminSessions.get(token) < Date.now()) {
      adminSessions.delete(token);
      return sendJson(res, 401, { error: 'ADMIN_LOGIN_REQUIRED' });
    }
    const store = readStore();
    const history = Object.entries(store.days)
      .map(([date, day]) => {
        const winner = winnerFor(day);
        return winner ? {
          date,
          sentence: winner.sentence,
          votes: winner.votes.length,
          submissionCount: day.entries.length
        } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.date.localeCompare(a.date));
    return sendJson(res, 200, { history });
  }

  return false;
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (pathname.startsWith('/api/')) {
    const handled = await handleApi(req, res, pathname);
    if (handled !== false) return;
  }
  if (req.method === 'POST' && req.url === '/api/feedback') {
    if (!process.env.UPSTAGE_API_KEY) {
      return sendJson(res, 503, { error: 'AI_KEY_MISSING' });
    }

    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 12_000) req.destroy();
    });
    req.on('end', async () => {
      try {
        const { sentence } = JSON.parse(body || '{}');
        if (typeof sentence !== 'string' || !sentence.trim() || sentence.length > 500) {
          return sendJson(res, 400, { error: 'INVALID_SENTENCE' });
        }

        const requestBody = JSON.stringify({
            model: 'solar-mini-4-5',
            messages: [
              {
                role: 'system',
                content: '당신은 초등학생의 독서 한 줄 기록을 응원하는 다정한 선생님입니다. 문장에 담긴 생각이나 느낌을 짚고, 구체적으로 칭찬하는 피드백을 한국어 한두 문장으로 작성하세요. 정답을 평가하거나 문장을 고쳐 쓰지 말고, 학생의 표현을 존중하세요. 80자 이내로 답하세요.'
              },
              { role: 'user', content: `학생이 책을 읽고 적은 한 줄: ${sentence.trim()}` }
            ],
            temperature: 0.7,
            max_tokens: 120
        });
        const requestOptions = {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.UPSTAGE_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: requestBody
        };
        let response = await fetch('https://api.upstage.ai/v1/solar/chat/completions', requestOptions);
        let result = await response.json().catch(() => ({}));
        let errorCode = result.error?.code;

        if (response.status === 403 && errorCode === 'data_residency_region_mismatch') {
          response = await fetch('https://kr.api.upstage.ai/v1/solar/chat/completions', requestOptions);
          result = await response.json().catch(() => ({}));
          errorCode = result.error?.code;
        }

        if (!response.ok) {
          return sendJson(res, 502, { error: 'AI_REQUEST_FAILED', upstreamStatus: response.status, errorCode });
        }
        const feedback = result.choices?.[0]?.message?.content?.trim();
        if (!feedback) return sendJson(res, 502, { error: 'EMPTY_AI_RESPONSE' });
        sendJson(res, 200, { feedback });
      } catch {
        sendJson(res, 400, { error: 'INVALID_REQUEST' });
      }
    });
    return;
  }

  const requestedPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const filePath = path.join(root, requestedPath === '/' ? 'index.html' : requestedPath);
  if (!filePath.startsWith(root)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': mimeTypes[path.extname(filePath)] || 'application/octet-stream' });
    res.end(content);
  });
});

server.listen(port, '0.0.0.0', () => {
  console.log(`Reading journal ready on port ${port}`);
});
