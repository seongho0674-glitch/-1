const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const port = Number(process.env.PORT || 3000);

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

const server = http.createServer(async (req, res) => {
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
