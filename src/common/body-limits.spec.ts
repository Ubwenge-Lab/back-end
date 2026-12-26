import express from 'express';
import request from 'supertest';
import {
  bodyParserErrorHandler,
  createBodyParsers,
  isLargeBodyPath,
} from './body-limits';

function app() {
  const a = express();
  a.use(...createBodyParsers());
  a.use(bodyParserErrorHandler);
  a.use((req, res) => res.json({ ok: true, rawBody: !!(req as any).rawBody }));
  return a;
}

describe('request body limits', () => {
  it('only the document routes are on the large list', () => {
    expect(isLargeBodyPath('/api/auth/register/pharmacy')).toBe(true);
    expect(isLargeBodyPath('/api/auth/branch/upload-license?x=1')).toBe(true);
    expect(isLargeBodyPath('/api/medications')).toBe(true);
    expect(isLargeBodyPath('/api/auth/login')).toBe(false);
    expect(isLargeBodyPath('/api/orders')).toBe(false);
    expect(isLargeBodyPath('/api/chat/messages')).toBe(false);
  });

  it('a normal-size JSON body passes on any route', async () => {
    await request(app())
      .post('/api/auth/login')
      .send({ a: 'x'.repeat(10_000) })
      .expect(200);
  });

  it('a 2 MB JSON body is refused with a JSON 413 on an ordinary route', async () => {
    const res = await request(app())
      .post('/api/auth/login')
      .send({ a: 'x'.repeat(2 * 1024 * 1024) })
      .expect(413);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.body).toMatchObject({ statusCode: 413 });
    expect(typeof res.body.message).toBe('string');
  });

  it('the same body is accepted on a document route, and a huge one is not', async () => {
    await request(app())
      .post('/api/auth/register/pharmacy')
      .send({ a: 'x'.repeat(2 * 1024 * 1024) })
      .expect(200);
    await request(app())
      .post('/api/auth/register/pharmacy')
      .send({ a: 'x'.repeat(16 * 1024 * 1024) })
      .expect(413);
  });

  it('a large urlencoded body is refused too', async () => {
    await request(app())
      .post('/api/orders')
      .type('form')
      .send('a=' + 'x'.repeat(2 * 1024 * 1024))
      .expect(413);
  });

  it('malformed JSON is a JSON 400, not an HTML page', async () => {
    const res = await request(app())
      .post('/api/orders')
      .set('Content-Type', 'application/json')
      .send('{"a":')
      .expect(400);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.body.statusCode).toBe(400);
  });

  it('keeps the raw body for the signed fulfilment webhook', async () => {
    const res = await request(app())
      .post('/api/prescriptions/webhook/external-fulfillment')
      .send({ a: 1 })
      .expect(200);
    expect(res.body.rawBody).toBe(true);
  });
});
