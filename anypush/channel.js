'use strict';

// The anypush channel address is a capability: anyone who has it can push to the owner's
// phone. Nothing in this file puts the address, or the token in it, into an error, a
// status or an output message.

const { version } = require('../package.json');

const USER_AGENT = `anypush-node-red/${version}`;
const CHANNEL_ORIGIN = 'https://anypush.app/h/';
const TIMEOUT_MS = 15000;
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
  const headers = { 'Content-Type': 'application/json' };
  if (typeof msg.idempotencyKey === 'string' && msg.idempotencyKey.trim() !== '') {
    headers['Idempotency-Key'] = msg.idempotencyKey.trim();
  }
  return { path: '', headers, body: JSON.stringify(body), jobStatus: false };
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
  return { path: `/${status}`, headers, body, status, jobStatus: true };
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
    if (!revealsChannel(value)) {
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
function networkReason(error) {
  if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return `no answer within ${TIMEOUT_MS / 1000} seconds`;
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
      method: 'POST',
      headers,
      body: request.body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw new AnypushError(`Could not reach anypush: ${networkReason(error)}`, 'unreachable');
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
  jobStatusRequest,
  publicAnswer,
  post,
};
