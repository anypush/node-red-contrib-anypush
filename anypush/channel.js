'use strict';

// The anypush channel address is a capability: anyone who has it can push to the owner's
// phone. Nothing in this file puts the address, or the token in it, into an error, a
// status or an output message.

const { version } = require('../package.json');

const USER_AGENT = `anypush-node-red/${version}`;
const CHANNEL_ORIGIN = 'https://anypush.app/h/';
const TIMEOUT_MS = 15000;
// A held request (an ask with a wait, or a read with a wait) gets its wait and this margin.
const HELD_MARGIN_MS = 30000;
const MAX_WAIT_SECONDS = 900;
const PRIORITIES = ['low', 'normal', 'high'];

const INVALID_ADDRESS_MESSAGE =
  'The anypush channel node does not hold a channel address. Copy the address from the anypush app ' +
  '(https://anypush.app/h/ followed by the token) or paste the token alone.';

const ADDRESS_PATTERN = /^(?:https:\/\/anypush\.app\/h\/)?([a-z2-7]{24,52})\/?$/i;

/** An error whose message is safe to show: it never carries the channel address. */
class AnypushError extends Error {
  constructor(message, short, statusCode) {
    super(message);
    this.name = 'AnypushError';
    this.short = short;
    if (statusCode !== undefined) {
      this.statusCode = statusCode;
    }
  }
}

/** The channel token in an address or bare token, or undefined when the value is neither. */
function channelToken(address) {
  if (typeof address !== 'string') {
    return undefined;
  }
  const match = ADDRESS_PATTERN.exec(address.trim());
  return match ? match[1].toLowerCase() : undefined;
}

function redact(text) {
  return String(text)
    .replace(/(anypush\.app\/h\/)[^\s/"'?#]+/gi, '$1[channel]')
    .replace(/\b[a-z2-7]{24,52}\b/gi, '[redacted]');
}

function asText(value) {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('utf8');
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function isHttpUrl(value) {
  return /^https?:\/\/\S+$/i.test(value);
}

function isHttpsUrl(value) {
  return typeof value === 'string' && /^https:\/\/\S+$/i.test(value);
}

/** The ring and picture fields of a message or a question: msg.ring and msg.image override the node. */
function ringAndImage(msg, config, body) {
  const ring = msg.ring !== undefined ? msg.ring : config.ring;
  if (ring === true) {
    body.ring = true;
  }
  const image = msg.image !== undefined && msg.image !== '' ? msg.image : config.image || '';
  if (image !== '') {
    if (!isHttpsUrl(image)) {
      throw new AnypushError('The picture must be an https address (a PNG, JPEG or WebP of at most 5 MB)', 'bad picture');
    }
    body.image = image;
  }
}

function waitSeconds(value) {
  const wait = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (wait === undefined || wait === '' || wait === null) {
    return 0;
  }
  if (typeof wait !== 'number' || !Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) {
    throw new AnypushError(`The wait must be a whole number of seconds from 0 to ${MAX_WAIT_SECONDS}`, 'bad wait');
  }
  return wait;
}

/**
 * The request for a message: msg.payload is the message (objects as JSON). The title is the
 * node's title, or msg.topic when the node has none. msg.priority and msg.url override the
 * node's fields. msg.idempotencyKey, when set, makes anypush send the message once a day.
 */
function messageRequest(msg, config) {
  const message = asText(msg.payload);
  if (message.trim() === '') {
    throw new AnypushError('msg.payload is empty: anypush needs a message of 1 to 4096 characters', 'empty message');
  }

  const title = config.title ? config.title : asText(msg.topic);
  const priority = msg.priority !== undefined && msg.priority !== '' ? msg.priority : config.priority || 'normal';
  if (!PRIORITIES.includes(priority)) {
    throw new AnypushError('The priority must be low, normal or high', 'bad priority');
  }
  const url = msg.url !== undefined && msg.url !== '' ? msg.url : config.url || '';
  if (url !== '' && (typeof url !== 'string' || !isHttpUrl(url))) {
    throw new AnypushError('The URL must start with http:// or https://', 'bad url');
  }

  const body = { message, priority };
  if (title !== '') {
    body.title = title;
  }
  if (url !== '') {
    body.url = url;
  }
  ringAndImage(msg, config, body);
  const headers = { 'Content-Type': 'application/json' };
  if (typeof msg.idempotencyKey === 'string' && msg.idempotencyKey.trim() !== '') {
    headers['Idempotency-Key'] = msg.idempotencyKey.trim();
  }
  return { method: 'POST', path: '', headers, body: JSON.stringify(body), jobStatus: false, timeoutMs: TIMEOUT_MS };
}

/** The answers to tap: an array, or a string separated by commas. */
function choicesFrom(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return list.map((choice) => (typeof choice === 'string' ? choice.trim() : '')).filter((choice) => choice !== '');
}

/**
 * The request for a question: msg.payload is the question. The answers to tap, the typed reply,
 * the default, the expiry and the wait come from the node; msg.choices, msg.reply, msg.default,
 * msg.expires and msg.wait override them. With a wait the node holds the message until the answer
 * comes; msg.idempotencyKey makes a retry wait on the same question.
 */
function askRequest(msg, config) {
  const message = asText(msg.payload);
  if (message.trim() === '') {
    throw new AnypushError('msg.payload is empty: anypush needs a question of 1 to 4096 characters', 'empty question');
  }
  const title = config.title ? config.title : asText(msg.topic);
  const choices = choicesFrom(msg.choices !== undefined ? msg.choices : config.choices);
  const reply = msg.reply !== undefined ? msg.reply === true : config.reply === true;
  if (choices.length === 0 && !reply) {
    throw new AnypushError('A question needs answers to tap (2 to 8) or a typed reply', 'no answers');
  }
  if (choices.length > 0 && (choices.length < 2 || choices.length > 8)) {
    throw new AnypushError('A question takes 2 to 8 answers to tap', 'bad answers');
  }
  if (choices.some((choice) => choice.length > 32)) {
    throw new AnypushError('An answer to tap is at most 32 characters', 'bad answers');
  }
  const defaultAnswer = msg.default !== undefined ? msg.default : config.defaultAnswer || '';
  if (defaultAnswer !== '' && !choices.includes(defaultAnswer)) {
    throw new AnypushError('The default answer must be one of the answers', 'bad default');
  }
  const expires = msg.expires !== undefined ? msg.expires : config.expires || '';
  const wait = waitSeconds(msg.wait !== undefined ? msg.wait : config.wait);

  const ask = {};
  if (choices.length > 0) {
    ask.choices = choices;
  }
  if (reply) {
    ask.reply = true;
  }
  if (defaultAnswer !== '') {
    ask.default = defaultAnswer;
  }
  if (expires !== '') {
    ask.expires = expires;
  }
  if (wait > 0) {
    ask.wait = wait;
  }
  const body = { message, ask };
  if (title !== '') {
    body.title = title;
  }
  ringAndImage(msg, config, body);
  const headers = { 'Content-Type': 'application/json' };
  if (typeof msg.idempotencyKey === 'string' && msg.idempotencyKey.trim() !== '') {
    headers['Idempotency-Key'] = msg.idempotencyKey.trim();
  }
  return {
    method: 'POST',
    path: '',
    headers,
    body: JSON.stringify(body),
    jobStatus: false,
    timeoutMs: wait > 0 ? wait * 1000 + HELD_MARGIN_MS : TIMEOUT_MS,
  };
}

/** The request for a question's answer: msg.payload is the message id the ask returned. */
function answerRequest(msg, config) {
  const raw = msg.payload;
  const id = typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : raw;
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) {
    throw new AnypushError('In answer mode msg.payload must be the message id that the ask returned', 'bad id');
  }
  const wait = waitSeconds(msg.wait !== undefined ? msg.wait : config.wait);
  return {
    method: 'GET',
    path: `/messages/${id}${wait > 0 ? `?wait=${wait}` : ''}`,
    headers: {},
    body: undefined,
    jobStatus: false,
    timeoutMs: wait > 0 ? wait * 1000 + HELD_MARGIN_MS : TIMEOUT_MS,
  };
}

/** The request for a job's exit status: msg.payload is the status (0 to 255), msg.log the text. */
function jobStatusRequest(msg) {
  const raw = msg.payload;
  const status = typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : raw;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 0 || status > 255) {
    throw new AnypushError(
      'In job status mode msg.payload must be the exit status, a whole number from 0 to 255',
      'bad status',
    );
  }
  const log = asText(msg.log);
  const headers = {};
  let body;
  if (log !== '') {
    headers['Content-Type'] = 'text/plain; charset=utf-8';
    body = log;
  }
  return { method: 'POST', path: `/${status}`, headers, body, status, jobStatus: true, timeoutMs: TIMEOUT_MS };
}

function parseJson(text) {
  if (text.trim() === '') {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** True when a value, at any depth, would reveal the channel address or a token. */
function revealsChannel(value) {
  const text = JSON.stringify(value) || '';
  return /anypush\.app\/h\//i.test(text) || /\b[a-z2-7]{24,52}\b/i.test(text);
}

/**
 * The part of an anypush answer that is safe to pass on. The 202 answer's status_url contains
 * the channel address, so it is left out, and so is any other field that carries the address
 * or a token, however deeply nested.
 */
function publicAnswer(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }
  const answer = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'answer') {
      // What a person tapped or typed: a long word in a typed reply must not make it disappear.
      answer[key] = value;
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const inner = publicAnswer(value);
      // An object that held nothing but the address goes entirely.
      if (Object.keys(inner).length > 0 || Object.keys(value).length === 0) {
        answer[key] = inner;
      }
    } else if (!revealsChannel(value)) {
      answer[key] = value;
    }
  }
  return answer;
}

function serverMessage(parsed) {
  if (parsed === null || typeof parsed !== 'object') {
    return undefined;
  }
  const flat = parsed.message;
  const nested = parsed.error && typeof parsed.error === 'object' ? parsed.error.message : undefined;
  const message = typeof flat === 'string' ? flat : nested;
  return typeof message === 'string' && message !== '' ? redact(message) : undefined;
}

function answerError(statusCode, retryAfter, parsed, jobStatus) {
  const retry = retryAfter ? ` Retry after ${retryAfter} seconds.` : '';
  switch (statusCode) {
    case 404:
      return new AnypushError(
        'No anypush channel at this address: the address is wrong, or the channel was deleted',
        '404 no channel',
        statusCode,
      );
    case 409:
      if (jobStatus) {
        return new AnypushError(
          'This anypush channel does not take job statuses (a check-in channel answers 409)',
          '409 check-in channel',
          statusCode,
        );
      }
      return new AnypushError(
        `anypush answered with HTTP status 409${serverMessage(parsed) ? `: ${serverMessage(parsed)}` : ''}`,
        '409 error',
        statusCode,
      );
    case 413:
      return new AnypushError(
        'The message is too large for anypush: the whole request may be at most 64 KiB',
        '413 too large',
        statusCode,
      );
    case 422:
      return new AnypushError(
        `anypush refused the message: ${serverMessage(parsed) || 'a field is wrong'}`,
        '422 refused',
        statusCode,
      );
    case 429:
      return new AnypushError(
        `Too many messages to this anypush channel (60 a minute per channel, or the app's daily cap).${retry}`,
        '429 too many',
        statusCode,
      );
    case 503:
      return new AnypushError(`anypush is briefly unavailable.${retry}`, '503 unavailable', statusCode);
    default: {
      const reason = serverMessage(parsed);
      return new AnypushError(
        `anypush answered with HTTP status ${statusCode}${reason ? `: ${reason}` : ''}`,
        `${statusCode} error`,
        statusCode,
      );
    }
  }
}

/** Why fetch failed, from its error code only: fetch's own message can contain the URL. */
function networkReason(error, timeoutMs) {
  if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return `no answer within ${Math.round(timeoutMs / 1000)} seconds`;
  }
  const code = error && error.cause && error.cause.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) {
    return code;
  }
  return 'network error';
}

/** Posts a request to the channel. Resolves with the safe part of anypush's answer. */
async function post(token, request) {
  const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json', ...request.headers };
  let response;
  let text;
  try {
    response = await fetch(`${CHANNEL_ORIGIN}${token}${request.path}`, {
      method: request.method || 'POST',
      headers,
      body: request.body,
      signal: AbortSignal.timeout(request.timeoutMs || TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw new AnypushError(`Could not reach anypush: ${networkReason(error, request.timeoutMs || TIMEOUT_MS)}`, 'unreachable');
  }
  const parsed = parseJson(text);
  if (response.status >= 200 && response.status < 300) {
    return publicAnswer(parsed);
  }
  throw answerError(response.status, response.headers.get('retry-after'), parsed, request.jobStatus);
}

module.exports = {
  USER_AGENT,
  INVALID_ADDRESS_MESSAGE,
  AnypushError,
  channelToken,
  messageRequest,
  askRequest,
  answerRequest,
  jobStatusRequest,
  publicAnswer,
  post,
};
