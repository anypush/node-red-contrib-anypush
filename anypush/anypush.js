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
    node.mode = config.mode === 'status' ? 'status' : 'message';
    node.config = {
      title: config.title || '',
      priority: config.priority || 'normal',
      url: config.url || '',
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
        const request =
          node.mode === 'status' ? channel.jobStatusRequest(msg) : channel.messageRequest(msg, node.config);
        const answer = await channel.post(token, request);

        let text = node.mode === 'status' ? `status ${request.status} sent` : 'sent';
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
