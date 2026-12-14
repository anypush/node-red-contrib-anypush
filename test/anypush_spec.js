'use strict';

// Runs the nodes in Node-RED's test runtime with fetch replaced by a fake. No server is
// started and nothing leaves the machine. The token below is fake.

const assert = require('node:assert/strict');
const { inspect } = require('node:util');
const helper = require('node-red-node-test-helper');
const anypushNode = require('../anypush/anypush.js');
const { version } = require('../package.json');

helper.init(require.resolve('node-red'));

const TOKEN = 'abcdefghijklmnopqrstuvwx';
const ADDRESS = `https://anypush.app/h/${TOKEN}`;

function flow(nodeProps = {}) {
  return [
    { id: 'c1', type: 'anypush-channel', name: 'test channel' },
    {
      id: 'n1',
      type: 'anypush',
      name: '',
      channel: 'c1',
      mode: 'message',
      title: '',
      priority: 'normal',
      url: '',
      wires: [['out']],
      ...nodeProps,
    },
    { id: 'out', type: 'helper' },
  ];
}

const credentials = (address = ADDRESS) => ({ c1: { address } });

function answer(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const ACCEPTED = () =>
  answer(202, { id: 1042, duplicate: false, status_url: `${ADDRESS}/messages/1042` });

function assertNoToken(value, label) {
  assert.ok(!inspect(value, { depth: 30, showHidden: true }).includes(TOKEN), `${label} contains the token`);
}

describe('anypush node', function () {
  const realFetch = globalThis.fetch;
  let requests;
  let reply;

  // No helper.startServer(): the nodes need no HTTP admin server, so none is started.
  beforeEach(function () {
    requests = [];
    reply = ACCEPTED;
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), ...init });
      return reply(String(url), init);
    };
  });

  afterEach(async function () {
    globalThis.fetch = realFetch;
    await helper.unload();
  });

  // Loads the flow, sends one message, and resolves with what came out and what was reported.
  async function send(msg, { props, address } = {}) {
    await helper.load(anypushNode, flow(props), credentials(address));
    const n1 = helper.getNode('n1');
    const out = helper.getNode('out');
    const errors = [];
    const statuses = [];
    n1.on('call:error', (call) => errors.push(call.args));
    n1.on('call:status', (call) => statuses.push(call.args[0]));
    const result = await new Promise((resolve) => {
      out.on('input', (outMsg) => resolve({ msg: outMsg }));
      n1.on('call:error', () => setImmediate(() => resolve({})));
      n1.receive(msg);
    });
    const report = { ...result, errors, statuses, log: helper.log().args };
    assertNoToken(report, 'output, errors, status or log');
    return report;
  }

  it('loads with its config node', async function () {
    await helper.load(anypushNode, flow({ name: 'phone' }), credentials());
    const n1 = helper.getNode('n1');
    assert.equal(n1.name, 'phone');
    assert.equal(n1.channel.credentials.address, ADDRESS);
  });

  it('sends msg.payload as the message, with the User-Agent, and outputs the answer without status_url', async function () {
    const { msg, statuses } = await send({ payload: 'Backup failed on nas' });
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.url, ADDRESS);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['Content-Type'], 'application/json');
    assert.equal(request.headers['User-Agent'], `anypush-node-red/${version}`);
    assert.deepEqual(JSON.parse(request.body), { message: 'Backup failed on nas', priority: 'normal' });
    assert.deepEqual(msg.payload, { id: 1042, duplicate: false });
    assert.deepEqual(statuses.at(-1), { fill: 'green', shape: 'dot', text: 'sent' });
  });

  it('stringifies an object payload and takes the title from msg.topic', async function () {
    await send({ payload: { disk: 'sda', free: '2%' }, topic: 'nas' });
    const body = JSON.parse(requests[0].body);
    assert.equal(body.message, '{"disk":"sda","free":"2%"}');
    assert.equal(body.title, 'nas');
  });

  it("prefers the node's title over msg.topic", async function () {
    await send({ payload: 'x', topic: 'from-topic' }, { props: { title: 'from-node' } });
    assert.equal(JSON.parse(requests[0].body).title, 'from-node');
  });

  it('lets msg.priority and msg.url override the node fields', async function () {
    const props = { priority: 'low', url: 'https://example.com/node' };
    await send({ payload: 'x' }, { props });
    assert.deepEqual(JSON.parse(requests[0].body), {
      message: 'x',
      priority: 'low',
      url: 'https://example.com/node',
    });

    await helper.unload();
    requests = [];
    await send({ payload: 'x', priority: 'high', url: 'https://example.com/msg' }, { props });
    assert.deepEqual(JSON.parse(requests[0].body), {
      message: 'x',
      priority: 'high',
      url: 'https://example.com/msg',
    });
  });

  it('sends msg.idempotencyKey as the Idempotency-Key header', async function () {
    await send({ payload: 'x', idempotencyKey: 'backup-2026-11-25' });
    assert.equal(requests[0].headers['Idempotency-Key'], 'backup-2026-11-25');
  });

  it('refuses a bad priority, URL or empty payload without sending', async function () {
    for (const msg of [{ payload: 'x', priority: 'urgent' }, { payload: 'x', url: 'ftp://x' }, { payload: '' }]) {
      const { errors, statuses } = await send(msg);
      assert.equal(requests.length, 0);
      assert.equal(errors.length, 1);
      assert.equal(statuses.at(-1).fill, 'red');
      await helper.unload();
    }
  });

  it('in job status mode posts to /<status> with msg.log as plain text', async function () {
    reply = () => answer(202, { id: 7, duplicate: false });
    const { msg, statuses } = await send(
      { payload: 3, log: 'rsync: connection refused' },
      { props: { mode: 'status' } },
    );
    assert.equal(requests[0].url, `${ADDRESS}/3`);
    assert.equal(requests[0].body, 'rsync: connection refused');
    assert.equal(requests[0].headers['Content-Type'], 'text/plain; charset=utf-8');
    assert.deepEqual(msg.payload, { id: 7, duplicate: false });
    assert.equal(statuses.at(-1).text, 'status 3 sent');
  });

  it('in job status mode sends a heartbeat for "0" with no body', async function () {
    reply = () => answer(200, '');
    const { msg } = await send({ payload: '0' }, { props: { mode: 'status' } });
    assert.equal(requests[0].url, `${ADDRESS}/0`);
    assert.equal(requests[0].body, undefined);
    assert.deepEqual(msg.payload, {});
  });

  it('in job status mode refuses a status outside 0 to 255', async function () {
    for (const payload of [256, -1, 1.5, 'abc', null]) {
      const { errors } = await send({ payload }, { props: { mode: 'status' } });
      assert.equal(requests.length, 0);
      assert.match(errors[0][0].message, /0 to 255/);
      await helper.unload();
    }
  });

  const refusals = [
    [404, {}, {}, /No anypush channel at this address/, '404 no channel'],
    [409, {}, {}, /HTTP status 409/, '409 error'],
    [413, {}, {}, /too large/, '413 too large'],
    [422, { code: 'app_message_invalid', message: 'The message is required.' }, {}, /refused the message: The message is required\./, '422 refused'],
    [429, {}, { 'Retry-After': '30' }, /Too many messages.*Retry after 30 seconds/, '429 too many'],
    [503, {}, { 'Retry-After': '5' }, /briefly unavailable\. Retry after 5 seconds/, '503 unavailable'],
  ];

  for (const [status, body, headers, pattern, short] of refusals) {
    it(`reports ${status} with node.error(err, msg), a red ring and no address`, async function () {
      reply = () => answer(status, body, headers);
      const sent = { payload: 'x', _msgid: 'm1' };
      const { msg, errors, statuses, log } = await send(sent);
      assert.equal(msg, undefined, 'nothing is sent on');
      // The runtime log is captured, so the token check in send() covers it too.
      assert.ok(inspect(log, { depth: 10 }).includes(errors[0][0].message), 'the error reached the log');
      assert.equal(errors.length, 1);
      const [err, errMsg] = errors[0];
      assert.match(err.message, pattern);
      assert.equal(err.statusCode, status);
      assert.equal(errMsg.payload, 'x');
      assert.deepEqual(statuses.at(-1), { fill: 'red', shape: 'ring', text: short });
    });
  }

  it('names the check-in channel on a 409 only in job status mode', async function () {
    reply = () => answer(409, {});
    const { errors, statuses } = await send({ payload: 1 }, { props: { mode: 'status' } });
    assert.match(errors[0][0].message, /does not take job statuses/);
    assert.equal(statuses.at(-1).text, '409 check-in channel');
  });

  it('leaves out any answer field that carries the address or a token, at any depth', async function () {
    reply = (url) =>
      answer(202, { id: 1, duplicate: false, links: { status: `${url}/messages/1` }, channel: TOKEN, note: 'kept' });
    const { msg } = await send({ payload: 'x' });
    assert.deepEqual(msg.payload, { id: 1, duplicate: false, note: 'kept' });
  });

  it('reports a network failure without the URL that fetch put in its error', async function () {
    reply = (url) => {
      throw new TypeError(`Failed to parse URL from ${url}`, { cause: { code: 'ECONNREFUSED', url } });
    };
    const { errors } = await send({ payload: 'x' });
    assert.equal(errors[0][0].message, 'Could not reach anypush: ECONNREFUSED');
  });

  it('reports a wrong address in the config node without echoing it, and sends nothing', async function () {
    const { errors } = await send({ payload: 'x' }, { address: `https://example.com/h/${TOKEN}` });
    assert.equal(requests.length, 0);
    assert.match(errors[0][0].message, /does not hold a channel address/);
  });

  it('accepts the bare token as the address', async function () {
    await send({ payload: 'x' }, { address: ` ${TOKEN}\n` });
    assert.equal(requests[0].url, ADDRESS);
  });

  it('sends a ring and a picture with a message, and refuses a picture that is not https', async function () {
    await send({ payload: 'Someone at the door', ring: true, image: 'https://example.com/snapshots/door.png' });
    assert.deepEqual(JSON.parse(requests[0].body), {
      message: 'Someone at the door',
      priority: 'normal',
      ring: true,
      image: 'https://example.com/snapshots/door.png',
    });
    requests.length = 0;
    await helper.unload();
    const { errors } = await send({ payload: 'x', image: 'http://example.com/a.png' });
    assert.equal(requests.length, 0);
    assert.match(errors[0][0].message, /https address/);
  });

  describe('ask mode', function () {
    const props = { mode: 'ask', choices: 'Deploy, Hold', defaultAnswer: 'Hold', expires: '30m', wait: 120 };

    it('posts the question, holds it for the wait, and outputs the answer without status_url', async function () {
      reply = (url) =>
        answer(200, {
          id: 77,
          answer: 'Deploy',
          timed_out: false,
          status_url: `${url}/messages/77`,
          ask: { status: 'answered', answer: 'Deploy' },
        });
      const { msg, statuses } = await send({ payload: 'Deploy build 412?', idempotencyKey: 'b412' }, { props });
      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].headers['Idempotency-Key'], 'b412');
      assert.deepEqual(JSON.parse(requests[0].body), {
        message: 'Deploy build 412?',
        ask: { choices: ['Deploy', 'Hold'], default: 'Hold', expires: '30m', wait: 120 },
      });
      assert.deepEqual(msg.payload, {
        id: 77,
        answer: 'Deploy',
        timed_out: false,
        ask: { status: 'answered', answer: 'Deploy' },
      });
      assert.deepEqual(statuses[0], { fill: 'blue', shape: 'ring', text: 'waiting for the answer' });
      assert.deepEqual(statuses.at(-1), { fill: 'green', shape: 'dot', text: 'answered' });
    });

    it('lets msg.choices, msg.reply and msg.wait override the node', async function () {
      await send(
        { payload: 'Which one?', choices: ['A', 'B', 'C'], reply: true, wait: 0 },
        { props: { ...props, defaultAnswer: '' } },
      );
      assert.deepEqual(JSON.parse(requests[0].body).ask, { choices: ['A', 'B', 'C'], reply: true, expires: '30m' });
    });

    it('keeps a typed reply that looks like a token', async function () {
      reply = () => answer(200, { id: 5, answer: 'electroencephalographically' });
      const { msg } = await send({ payload: 'Why?' }, { props: { mode: 'ask', reply: true, wait: 0 } });
      assert.equal(msg.payload.answer, 'electroencephalographically');
    });

    it('says when the wait ran out and nobody had answered', async function () {
      reply = () => answer(200, { id: 8, timed_out: true, ask: { status: 'waiting' } });
      const { msg, statuses } = await send({ payload: 'Home?' }, { props: { ...props, wait: 5 } });
      assert.equal(msg.payload.timed_out, true);
      assert.deepEqual(statuses.at(-1), { fill: 'green', shape: 'dot', text: 'asked, no answer yet' });
    });

    it('says no answer yet while an answer is null, in ask and answer mode', async function () {
      reply = () => answer(200, { id: 9, delivered: false, ask: { status: 'waiting', answer: null, answered_via: null } });
      const first = await send({ payload: '9' }, { props: { ...props, mode: 'answer', wait: 0 } });
      assert.deepEqual(first.statuses.at(-1), { fill: 'green', shape: 'dot', text: 'no answer yet' });
      await helper.unload();
      reply = () => answer(200, { id: 9, answer: null, timed_out: true, ask: { status: 'waiting' } });
      const second = await send({ payload: 'Deploy?' }, { props: { ...props, wait: 5 } });
      assert.deepEqual(second.statuses.at(-1), { fill: 'green', shape: 'dot', text: 'asked, no answer yet' });
    });

    it('says the default was used when answer mode reads an expired question', async function () {
      reply = () => answer(200, { id: 9, ask: { status: 'expired', answer: 'Hold', answered_via: 'default' } });
      const { statuses } = await send({ payload: '9' }, { props: { ...props, mode: 'answer', wait: 0 } });
      assert.deepEqual(statuses.at(-1), { fill: 'green', shape: 'dot', text: 'no answer in time, default used' });
    });

    it('says when the default answered because the wait ran out', async function () {
      reply = () =>
        answer(200, { id: 9, answer: 'Hold', timed_out: true, ask: { status: 'expired', answered_via: 'default' } });
      const { msg, statuses } = await send({ payload: 'Deploy?' }, { props: { ...props, wait: 5 } });
      assert.equal(msg.payload.answer, 'Hold');
      assert.deepEqual(statuses.at(-1), { fill: 'green', shape: 'dot', text: 'no answer in time, default used' });
    });

    it('refuses a question nobody can answer, before sending', async function () {
      for (const [msg, p] of [
        [{ payload: 'q' }, { mode: 'ask' }],
        [{ payload: 'q' }, { ...props, choices: 'Only one' }],
        [{ payload: 'q' }, { ...props, defaultAnswer: 'Maybe' }],
        [{ payload: 'q', wait: 901 }, props],
        [{ payload: '  ' }, props],
      ]) {
        requests.length = 0;
        await helper.unload();
        const { errors } = await send(msg, { props: p });
        assert.equal(requests.length, 0, JSON.stringify([msg, p]));
        assert.ok(errors.length > 0);
      }
    });
  });

  describe('answer mode', function () {
    it('reads the answer by message id and holds the read for the wait', async function () {
      reply = (url) =>
        answer(200, { id: 77, delivered: true, ask: { status: 'answered', answer: 'Hold' }, status_url: `${url}` });
      const { msg, statuses } = await send({ payload: 77 }, { props: { mode: 'answer', wait: 300 } });
      assert.equal(requests[0].method, 'GET');
      assert.equal(requests[0].url, `${ADDRESS}/messages/77?wait=300`);
      assert.equal(requests[0].body, undefined);
      assert.deepEqual(msg.payload, { id: 77, delivered: true, ask: { status: 'answered', answer: 'Hold' } });
      assert.deepEqual(statuses.at(-1), { fill: 'green', shape: 'dot', text: 'answered' });
    });

    it('needs the message id in msg.payload', async function () {
      const { errors } = await send({ payload: 'abc' }, { props: { mode: 'answer', wait: 0 } });
      assert.equal(requests.length, 0);
      assert.match(errors[0][0].message, /message id/);
    });
  });
});
