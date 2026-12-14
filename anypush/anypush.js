'use strict';

const channel = require('./channel');

module.exports = function (RED) {
  // Config node: holds the channel address in its credentials (type password), so the
  // address is stored encrypted, kept out of exported flows, and never sent back to the editor.
  function AnypushChannelNode(config) {
    RED.nodes.createNode(this, config);
    this.name = config.name;
  }
  RED.nodes.registerType('anypush-channel', AnypushChannelNode, {
    credentials: {
      address: { type: 'password' },
    },
  });

  function AnypushNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.channel = RED.nodes.getNode(config.channel);
    node.mode = ['status', 'ask', 'answer'].includes(config.mode) ? config.mode : 'message';
    node.config = {
      title: config.title || '',
      priority: config.priority || 'normal',
      url: config.url || '',
      ring: config.ring === true,
      image: config.image || '',
      choices: config.choices || '',
      reply: config.reply === true,
      defaultAnswer: config.defaultAnswer || '',
      expires: config.expires || '',
      wait: config.wait === undefined || config.wait === '' ? 0 : config.wait,
    };

    node.on('input', async function (msg, send, done) {
      try {
        if (!node.channel) {
          throw new channel.AnypushError('Choose an anypush channel in the node', 'no channel');
        }
        const token = channel.channelToken(node.channel.credentials && node.channel.credentials.address);
        if (token === undefined) {
          throw new channel.AnypushError(channel.INVALID_ADDRESS_MESSAGE, 'invalid address');
        }
        const builders = {
          status: () => channel.jobStatusRequest(msg),
          ask: () => channel.askRequest(msg, node.config),
          answer: () => channel.answerRequest(msg, node.config),
          message: () => channel.messageRequest(msg, node.config),
        };
        const request = builders[node.mode]();
        if (request.timeoutMs > 15000) {
          node.status({ fill: 'blue', shape: 'ring', text: 'waiting for the answer' });
        }
        const answer = await channel.post(token, request);

        let text = node.mode === 'status' ? `status ${request.status} sent` : 'sent';
        if (node.mode === 'ask') {
          const viaDefault = answer.ask && answer.ask.answered_via === 'default';
          text = viaDefault
            ? 'no answer in time, default used'
            : answer.timed_out === true && answer.answer === undefined
              ? 'asked, no answer yet'
              : answer.answer !== undefined
                ? 'answered'
                : 'asked';
        } else if (node.mode === 'answer') {
          text = answer.ask && answer.ask.answer !== undefined ? 'answered' : 'no answer yet';
        }
        if (answer.duplicate === true) {
          text = 'duplicate, not sent again';
        }
        node.status({ fill: 'green', shape: 'dot', text });
        msg.payload = answer;
        send(msg);
        done();
      } catch (error) {
        // Every error that reaches here was built by this package with a message that
        // leaves the address out; anything else is replaced, never passed on.
        const safe =
          error instanceof channel.AnypushError
            ? error
            : new channel.AnypushError('anypush node failed unexpectedly', 'error');
        node.status({ fill: 'red', shape: 'ring', text: safe.short || 'error' });
        node.error(safe, msg);
        done();
      }
    });

    node.on('close', function () {
      node.status({});
    });
  }
  RED.nodes.registerType('anypush', AnypushNode);
};
