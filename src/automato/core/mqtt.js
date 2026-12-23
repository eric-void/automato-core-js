/**
 * REFERENCE:
 * https://github.com/mqttjs/MQTT.js
 */

// require('mqtt')

AutomatoMqtt = function(system) {
  this.settings = {};
  this.connected = 0;
  this.connected_since = 0;
  this.client = false;
  this.cache = {};
  this.disconnect_queue = [];
  this.destroyed = false;

  // To avoid deadlocks and race conditions con mqtt client (possible in multi-thread environment with on_message and publish calls collisions) we use a "communication queue" to serialize all calls to on_message and publish
  // Like python there is a single thread, sleeping until a message is queued (queue.get() in python).
  // Javascript specific: the page has a single real thread, so a long queue is processed in short batches, to let the browser update the page. Timers are not used for this: when a tab is in background each setTimeout is slower (at least 1 second).
  this.mqtt_communication_thread = false;
  this.mqtt_communication_wake = null;
  this.mqtt_communication_batch_ms = 12;
  this.mqtt_communication_queue = null;
  this.mqtt_communication_queue_only_subscribe = true; // False = use queue for publish and subscribe, True = use it only for subscribe
  this.mqtt_communication_recent_delay = 0;
  this.mqtt_communication_recent_delay_timems = 0;

  // Used by test environment, to "pause" the mqtt listening thread
  // TODO JS: UNSUPPORTED
  // this.mqtt_subscribe_pause_on_topic = null;
  
  this.init = function(lsettings) {
    this.settings = {
      'client_id': 'device',
      'client_id_random_postfix': true,
      'broker_protocol': 'mqtt',
      'broker_host': '127.0.0.1',
      'broker_port': 1883,
      'broker_path': '', // websockets only: path of the url, for a broker behind a reverse proxy (for example '/mqtt')
      'broker_user': '',
      'broker_pass': '',
      'publish_before_connection_policy': 'connect', // connect, queue, error
      'message-logger': '',
      'warning_slow_queue_ms': 5000,
      'topic_filter_ignore': [], // A list of topic patterns (mqtt syntax or /regexp/)
      // all: True,
      // check_broken_connection: 5, // Number of seconds that a message published should be self-received. If not, the connection is considered broken and a reconnect attempt will be made. Use only with "all" = True
    };
    this.connected = 0;
    this.connected_since = 0;
    this.client = false;
    this.cache = {};
    this.disconnect_queue = [];
    this.destroyed = false;

    this._mqtt_communication_thread_stop();
    this.mqtt_communication_queue = []
    this.mqtt_communication_thread = thread_start(this._mqtt_communication_thread, true, this);

    if (lsettings)
      this.config(lsettings)
  }
  
  this.destroy = function() {
    this._mqtt_communication_thread_stop();
    if (this.connected)
      this.disconnect();
    this.destroyed = true;
  }

  this.config = function(lsettings) {
    Object.assign(this.settings, lsettings);
  }
  
  // callback(phase): 1 = connection started, 2 = connection established, 3 = first message received
  this.connect = function(callback = null) {
    this.settings['_connect_callback'] = callback
    let client_id = this.settings['client_id'];
    if (this.settings['client_id_random_postfix'])
      client_id = client_id + '-' + Math.random().toString(36).substring(2, 7);
    let path = this.settings['broker_path'] ? String(this.settings['broker_path']) : '';
    if (path && path[0] != '/')
      path = '/' + path;
    let url = this.settings['broker_protocol'] + '://' + this.settings['broker_host'] + ':' + this.settings['broker_port'] + path;
    console.debug('connecting to mqtt broker {url}, with client_id: {client_id} ...'.format({url: url, client_id: client_id}));
    let options = {clientId: client_id, connectTimeout: 10 * 1000, clean: true};
    // Empty credentials must not be sent: a broker with anonymous access closes the connection
    if (this.settings['broker_user'])
      options.username = this.settings['broker_user'];
    if (this.settings['broker_pass'])
      options.password = this.settings['broker_pass'];
    this.client = mqtt.connect(url, options);
    this._skipEmptyWrites(this.client);
    this.client.on('connect', this._onConnect.bind(this));
    // mqtt.js handles automatic reconnection. 'close' is emitted at every lost connection (the 'disconnect' event is only for a DISCONNECT packet sent by the broker)
    this.client.on('close', this._onDisconnect.bind(this));
    this.client.on('reconnect', this._onReconnect.bind(this));
    this.client.on('error', function(error) { console.error('mqtt client error', error); });
    this.client.on('message', this._onMessage.bind(this));
    this.connected = 1
    this.connected_since = 0
    if ('_connect_callback' in this.settings && this.settings['_connect_callback'])
      this.settings['_connect_callback'](this.connected)
  }

  /**
   * mqtt.js writes the empty payload of a message as a separate empty websocket frame, and mosquitto 2.1 closes the connection when it receives it.
   * The stream is rebuilt at every reconnection.
   */
  this._skipEmptyWrites = function(client) {
    function guard() {
      let stream = client.stream;
      if (stream) {
        let write = stream.write;
        stream.write = function(chunk) {
          return chunk !== null && chunk !== undefined && chunk.length === 0 ? true : write.apply(stream, arguments);
        };
      }
    }
    guard();
    if (client._setupStream) {
      let setupStream = client._setupStream;
      client._setupStream = function() {
        setupStream.apply(client, arguments);
        guard();
      };
    }
  }

  this._onConnect = function(connact) {
    console.debug('connected');
    if ("all" in this.settings && this.settings['all'])
      this.client.subscribe("#");
    else if ("subscribe" in this.settings)
      for (let v in this.settings["subscribe"])
        if (v != "[all]" && v != "[else]")
          this.client.subscribe(v);
    this.connected = 2;
    this.connected_since = system.time();
    if ('_connect_callback' in this.settings && this.settings['_connect_callback'])
      this.settings['_connect_callback'](this.connected);
    if (this.disconnect_queue.length) {
      console.debug("there is something to publish in the queue");
      for (let q of this.disconnect_queue)
        this.publish(q[0], q[1], q[2], q[3]);
      this.disconnect_queue = [];
    }
  }

  this._onDisconnect = function() {
    this.connected = 0
    this.connected_since = 0
    //if rc != 0:
    //  console.error('unexpected disconnection from mqtt broker');
    //else
      console.debug('disconnected from mqtt broker');
  }

  this._onReconnect = function() {
    this.connected = 1
    this.connected_since = 0
    console.debug('reconnecting to mqtt broker ...');
    if ('_connect_callback' in this.settings && this.settings['_connect_callback'])
      this.settings['_connect_callback'](this.connected);
  }
  
  /**
   * @return ms of delay in current messages queue (max delay in last minute)
   */
  this.queueDelay = function() {
    return this.mqtt_communication_recent_delay;
  }
  
  /**
   * @return ms of delay in current messages queue (actual)
   */
  this.queueDelayCurrent = function() {
    try {
      return this.mqtt_communication_queue.length ? system.timems() - this.mqtt_communication_queue[0]['timems'] : 0;
    } catch (exception) {
      return 0;
    }
  }
  
  this.queueTimems = function() {
    try {
      return this.mqtt_communication_queue.length ? this.mqtt_communication_queue[0]['timems'] : 0;
    } catch (exception) {
      return 0;
    }
  }

  this._mqtt_communication_thread_stop = function() {
    if (this.mqtt_communication_thread) {
      thread_end(this.mqtt_communication_thread);
      this.mqtt_communication_thread = false;
    }
    this._mqtt_communication_notify();
  }

  this._mqtt_communication_push = function(d) {
    this.mqtt_communication_queue.push(d);
    this._mqtt_communication_notify();
  }

  this._mqtt_communication_notify = function() {
    if (this.mqtt_communication_wake) {
      let wake = this.mqtt_communication_wake;
      this.mqtt_communication_wake = null;
      wake();
    }
  }

  this._mqtt_communication_wait = function() {
    return new Promise(resolve => { this.mqtt_communication_wake = resolve; });
  }

  // Let the browser do its work (MessageChannel is not slowed down in background, like timers)
  this._mqtt_communication_yield = function() {
    return new Promise(resolve => {
      let channel = new MessageChannel();
      channel.port1.onmessage = function() {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(0);
    });
  }

  this._mqtt_communication_thread = async function() {
    //console.warn("_mqtt_communication_thread");
    let batch_start = 0;
    while (thread_check(this)) {
      let d = this.context.mqtt_communication_queue.shift();
      if (d) {
        let timems = system.timems();
        let delay = timems - d['timems'];
        // Ignoring first 300 seconds from mqtt connections for warnings: i can receive a lot of retained messages, a slowdown is normal!
        let slow = system.time() > this.context.connected_since + 300 && delay > this.context.settings['warning_slow_queue_ms']
        if (slow)
          console.warn("Slow mqtt_communication_queue, last message fetched in {ms} ms: {msg}".format({ms: delay, msg: d}));
        if (this.context.mqtt_communication_recent_delay > 0 && this.context.mqtt_communication_recent_delay_timems < timems - 60000) {
          this.context.mqtt_communication_recent_delay = timems - this.context.mqtt_communication_recent_delay_timems < 3600000 ? this.context.mqtt_communication_recent_delay / Math.pow(2, (timems - this.context.mqtt_communication_recent_delay_timems) / 1000) : 0;
          if (this.context.mqtt_communication_recent_delay < 1000)
            this.context.mqtt_communication_recent_delay = 0;
          this.context.mqtt_communication_recent_delay_timems = this.context.mqtt_communication_recent_delay > 0 ? timems : 0;
        }
        if (delay > this.context.mqtt_communication_recent_delay) {
          this.context.mqtt_communication_recent_delay = delay;
          this.context.mqtt_communication_recent_delay_timems = timems;
        }
        
        if (d['type'] == 'publish')
          this.context._mqtt_communication_publish(d['topic'], d['payload'], d['qos'], d['retain']);

        else if (d['type'] == 'subscribe') {
          try {
            let decoded = this.context._decodePayload(d['payload']);
            // Python logs all the messages with settings["message-logger"]: here there are no loggers, and the console would be flooded
            if (slow)
              console.warn('received message{retained} {topic} = {payload}{delay}'.format({topic: d['topic'], payload: d['payload'], retained: d['retain'] ? ' (retained)' : '', delay: delay > 0 ? ' (' + delay + 'ms)' : ''}));
            
            if ("cache" in this.context.settings && this.context.settings['cache'])
              this.context.cache[d['topic']] = decoded;
            if ("subscribe" in this.context.settings) {
              let done = false;
              for (let v in this.context.settings["subscribe"]) {
                if (v != "[all]" && v != "[else]" && callable(this.context.settings["subscribe"][v])) {
                  let is_regex = v.startsWith("/") && v.endsWith("/");
                  let matches = is_regex ? this.context._topicMatchesToList(d['topic'].match(v.slice(1,-1))) : [];
                  if ((!is_regex && this.context.topicMatchesMQTT(v, d['topic'])) || (is_regex && matches.length)) {
                    this.context.settings["subscribe"][v](d['topic'], d['payload'], deepcopy(decoded), d['qos'], d['retain'], matches, d['timems']);
                    done = true;
                  }
                }
              }
              if (!done && "[else]" in this.context.settings["subscribe"])
                this.context.settings["subscribe"]["[else]"](d['topic'], d['payload'], deepcopy(decoded), d['qos'], d['retain'], null, d['timems']);
              if ("[all]" in this.context.settings["subscribe"])
                this.context.settings["subscribe"]["[all]"](d['topic'], d['payload'], deepcopy(decoded), d['qos'], d['retain'], null, d['timems']);
            }
          } catch (exception) {
            console.error('error in message handling', exception);
          }
          // TODO JS: UNSUPPORTED mqtt_subscribe_pause_on_topic 
          // if (this.context.mqtt_subscribe_pause_on_topic && d['topic'] == mqtt_subscribe_pause_on_topic) {
          //   while (this.context.mqtt_subscribe_pause_on_topic && d['topic'] == mqtt_subscribe_pause_on_topic)
          //     system.sleep(.1);
          //   system.sleep(.1);
          // }
        }
      }
      if (!this.context.mqtt_communication_queue.length) {
        await this.context._mqtt_communication_wait();
        batch_start = system.timems();
      } else if (system.timems() - batch_start >= this.context.mqtt_communication_batch_ms) {
        await this.context._mqtt_communication_yield();
        batch_start = system.timems();
      }
    }
  }

  this._mqtt_communication_publish = function(topic, payload, qos, retain) {
    console.debug("publishing on broker {topic} (qos = {qos}, retain = {retain})".format({topic: topic, qos: qos, retain: retain}));
    // TODO
    // if settings["message-logger"] != '':
    //   console.getLogger(settings["message-logger"]).info("publishing on broker {topic} = {payload} (qos = {qos}, retain = {retain})".format(topic = topic, payload = str(payload), qos = qos, retain = retain))
    try {
      // mqtt.js signature: publish(topic, message, options, callback)
      this.client.publish(topic, payload != null ? payload : '', {qos: qos ? qos : 0, retain: retain ? true : false});
    } catch (exception) {
      console.error("error publishing topic on broker", exception);
    }
  }

  this._onMessage = function(topic, payload, packet) {
    if (this.settings['topic_filter_ignore'])
      for (let f of this.settings['topic_filter_ignore'])
        if (this.topicMatches(topic, f).length)
          return;

    this._mqtt_communication_push({'type': 'subscribe', 'topic': topic, 'payload': payload.toString(), 'retain': packet.retain, 'qos': packet.qos, 'timems': system.timems()});
    if (this.connected < 3) {
      this.connected = 3;
      if ('_connect_callback' in this.settings && this.settings['_connect_callback'])
        this.settings['_connect_callback'](this.connected)
    }
    if (packet.retain && this.connected_since > 0 && system.time() > this.connected_since + 30)
      console.error("MQTT> Received a retained messages at boot finished: {topic} = {payload}".format({topic: topic, payload: payload}));
  }

  this.topicMatches = function(topic, pattern) {
    var is_regex = pattern.startsWith("/") && pattern.endsWith("/");
    if (is_regex)
      return this._topicMatchesToList(topic.match(pattern.slice(1, -1)));
    return this.topicMatchesMQTT(pattern, topic) ? [true] : [];
  }
  
  this.topicMatchesMQTT = function(pattern, topic) {
    // Same rules of the MQTT protocol (and of paho in python): "+" is a whole level (even empty), "#" the last levels. Every other character is literal
    if (topic.startsWith('$') != pattern.startsWith('$'))
      return false;
    let p = pattern.split('/');
    let t = topic.split('/');
    for (let i = 0; i < p.length; i ++) {
      if (p[i] == '#')
        return true;
      if (i >= t.length || (p[i] != '+' && p[i] != t[i]))
        return false;
    }
    return p.length == t.length;
  }

  this._topicMatchesToList = function(m) {
    return m ? m : [];
  }

  this._decodePayload = function(v) {
    if (typeof(v) == "string" && v.length && ((v[0] == '[' && v[v.length - 1] == ']') || (v[0] == '{' && v[v.length - 1] == '}')))
      return json_import(v);
    //f = parseFloat(v)
    //if (isNaN(f))
    //  return v;
    //i = parseInt(v)
    //return Math.abs(f - i) < 0.0001 ? i : f;
    return v;
  }

  this._timePayload = function(v) {
    if (typeof v == "string" && v.indexOf(":") >= 0) {
      let t = new Date(v).getTime();
      return !Number.isNaN(t) ? Math.floor(t / 1000) : null;
    }
    v = parseInt(v);
    if (Number.isNaN(v))
      return null;
    if (v > 1E12)
      v = Math.floor(v / 1000);
    return v;
  }

  this.disconnect = function() {
    this.client.end(false, function() {
      console.info("Disconnected");
      this.connected = 0;
      this.connected_since = 0;
    }.bind(this));
  }

  this.publish = function(topic, payload, qos = 0, retain = false) {
    if (typeof payload != "string" && payload != null) {
      payload = json_export(payload);
      if (payload == null) {
        // The error is already logged. An empty payload must not be published: with retain it would delete the message on the broker
        console.error("message not published, invalid payload for {topic}".format({topic: topic}));
        return;
      }
    }
    if (this.connected == 0) {
      if (this.settings['publish_before_connection_policy'] == 'connect') {
        console.debug("connecting broker and publishing {topic} (qos = {qos}, retain = {retain})".format({topic: topic, qos: qos, retain: retain}));
        if (this.settings["message-logger"] != '')
          // TODO getLogger(settings["message-logger"])
          console.info("publishing on broker {topic} = {payload} (qos = {qos}, retain = {retain})".format({topic: topic, payload: payload, qos: qos, retain: retain}));
        this.connect();
        this._mqtt_communication_publish(topic, payload, qos, retain);
        this.disconnect();
      } else if (this.settings['publish_before_connection_policy'] == 'queue') {
        console.debug("broker not connected, adding publish action to queue: {topic} (qos = {qos}, retain = {retain})".format({topic: topic, qos: qos, retain: retain}));
        if (this.settings["message-logger"] != '')
          // TODO getLogger(settings["message-logger"]).
          console.info("adding publish action to queue: {topic} = {payload} (qos = {qos}, retain = {retain})".format({topic: topic, payload: payload, qos: qos, retain: retain}));
        var replaced = false;
        for (let qi in this.disconnect_queue)
          if (this.disconnect_queue[qi][0] == topic) {
            this.disconnect_queue[qi] = [topic, payload, qos, retain];
            replaced = true;
            break;
          }
        if (!replaced)
          this.disconnect_queue.push([topic, payload, qos, retain]);
      } else {
        throw 'Tried to publish something before connecting';
      }
    } else {
      if (this.mqtt_communication_queue_only_subscribe)
        this._mqtt_communication_publish(topic, payload, qos, retain);
      else
        this._mqtt_communication_push({'type': 'publish', 'topic': topic, 'payload': payload, 'qos': qos, 'retain': retain, 'timems': system.timems()});
    }
  }

  this.get = function(topic, expr = false, _default = null) {
    if (!(topic in this.cache))
      return _default;
    if (!expr)
      return this.cache[topic];
    if (expr.indexOf('[') == -1)
      expr = '["' + expr.replace(/\./g, '"]["') + '"]';
    try {
      return eval("this.cache[topic]" + expr);
    } catch (exception) {
      return _default;
    }
  }
  
  this.getTime = function(topic, expr = false, _default = null) {
    var ret = this.get(topic, expr, _default);
    return ret != null ? this._timePayload(ret) : _default;
  }
  
  this.cachePrint = function() {
    console.debug(this.cache);
  }
};
