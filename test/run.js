#!/usr/bin/env node
/**
 * Unit tests of the JS core: node automato-core-js/test/run.js [filter]
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createContext, bootSystem, sleep, realConsole } = require('./harness.js');

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// Compare by value (regexp groups have no prototype, for example)
function plain(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}
function same(actual, expected) {
  assert.deepStrictEqual(plain(actual), plain(expected));
}

const LIGHT = {
  'light@lab': {
    'type': 'item',
    'caption': 'Light',
    'publish': {
      'home/light': {
        'type': 'object',
        'notify': 'Light is {payload[state]}',
        'events': {
          'output': "js:({ value: payload['state'], timer_to: 'timer' in payload ? payload['timer'] : 0, label: 'L' + payload['state'] })",
        },
      },
    },
    'subscribe': {
      'home/light/set': {
        'response': ['home/light'],
        'actions': {
          'output-set': { 'payload': "js:({ state: params['value'] })", 'qos': 1, 'retain': true },
        },
      },
      'home/light/get': {
        'response': ['home/light'],
        'actions': {
          'output-get': { 'payload': '' },
        },
      },
    },
  },
};

const SENSOR = {
  'sensor@lab': {
    'type': 'device',
    'publish': {
      '/^home/sensor/([0-9]+)$/': {
        'type': 'object',
        'events': {
          'temperature': "js:({ port: matches[1], value: payload['t'], unit: 'C' })",
        },
      },
    },
  },
};

//
// Entries lifecycle
//

test('on_entry_load_batch and on_entry_init_batch register their handlers', () => {
  let { system } = bootSystem();
  let batches = [];
  system.on_entry_load_batch(function(defs) { batches.push(['load', Object.keys(defs)]); });
  system.on_entry_init_batch(function(defs) { batches.push(['init', Object.keys(defs)]); });
  system.entry_load(LIGHT, false, false, false);
  same(batches, [['load', ['light@lab']], ['init', ['light@lab']]]);
});

test('on_entries_change handlers are called on load and unload', () => {
  let { system } = bootSystem();
  let calls = [];
  system.on_entries_change(function(loaded, unloaded) { calls.push([loaded, unloaded]); });
  system.entry_load(LIGHT, false, false, false);
  system.entry_unload('light@lab');
  same(calls, [[['light@lab'], []], [[], ['light@lab']]]);
});

test('on_entry_load_batch can ask to reload other entries', () => {
  let { system } = bootSystem(LIGHT);
  let done = false;
  system.on_entry_load_batch(function(defs) {
    if (!done) {
      done = true;
      return ['light@lab'];
    }
  });
  let inits = [];
  system.on_entry_init(function(entry) { inits.push(entry.id); });
  system.entry_load(SENSOR, false, false, false);
  same(inits.sort(), ['light@lab', 'sensor@lab']);
});

test('entry_unload really removes the entry and its index references', () => {
  let { system } = bootSystem(LIGHT);
  assert.ok(system.entry_get('light@lab'));
  system.entry_unload('light@lab');
  assert.strictEqual(system.entry_get('light@lab'), null);
  same(system.index_topic_published['home/light']['entries'], []);
});

test('a changed definition replaces the entry, with no duplicates in indexes', () => {
  let { system } = bootSystem(LIGHT);
  let changed = JSON.parse(JSON.stringify(LIGHT));
  changed['light@lab']['caption'] = 'New caption';
  system.entry_load(changed, false, false, false);
  assert.strictEqual(system.entry_get('light@lab').caption, 'New caption');
  same(system.index_topic_published['home/light']['entries'], ['light@lab']);
});

test('entry_load with unload_other_from_node unloads missing entries once', () => {
  let { system } = bootSystem(Object.assign({}, LIGHT, SENSOR));
  let calls = [];
  system.on_entries_change(function(loaded, unloaded) { calls.push(unloaded); });
  system.entry_load(LIGHT, 'lab', true, false);
  assert.strictEqual(system.entry_get('sensor@lab'), null);
  assert.ok(system.entry_get('light@lab'));
  same(calls, [['sensor@lab']]);
});

test('entry_reload reloads the entry', () => {
  let { system } = bootSystem(LIGHT);
  let before = system.entry_get('light@lab');
  let calls = [];
  system.on_entries_change(function(loaded, unloaded) { calls.push([loaded, unloaded]); });
  system.entry_reload('light@lab');
  let after = system.entry_get('light@lab');
  assert.ok(after);
  assert.notStrictEqual(after, before);
  same(calls, [[['light@lab'], ['light@lab']]]);
});

test('entry_unload_node_entries unloads the node entries', () => {
  let { system } = bootSystem(LIGHT);
  let calls = [];
  system.on_entries_change(function(loaded, unloaded) { calls.push(unloaded); });
  system.entry_unload_node_entries('lab');
  assert.strictEqual(system.entry_get('light@lab'), null);
  same(calls, [['light@lab']]);
});

test('destroy terminates', () => {
  let { system } = bootSystem(LIGHT);
  system.destroy();
});

test('entry id from definition follows the python priority (module, device, item)', () => {
  let { system } = bootSystem();
  system.entry_load([{ 'item': 'i', 'device': 'd' }], 'lab', false, true);
  assert.ok(system.entry_get('d@lab'));
});

test('events with :group in published topics can be loaded and are grouped', () => {
  let { system, receive } = bootSystem({
    'grouped@lab': { 'publish': { 'a/b': { 'type': 'object', 'events': { 'ev': "js:({ value: payload['v'] })", 'ev:group': 60 } } } },
  });
  assert.ok(system.entry_get('grouped@lab'));
  assert.ok('grouped@lab.ev' in system.events_groups);
  receive('a/b', '{"v": 1}');
  assert.strictEqual(system.event_get('grouped@lab.ev'), null);
});

//
// Indexes and topic definitions
//

test('merged definitions in topic indexes are built', () => {
  let { system } = bootSystem(Object.assign({}, LIGHT, {
    'other@lab': { 'publish': { 'home/light': { 'description': 'desc', 'type': 'object' } } },
  }));
  let def = system.topic_published_definition('home/light', null, true);
  assert.strictEqual(def['description'], 'desc');
  assert.strictEqual(def['type'], 'object, object');
  same(system.topic_published_definition('home/light')['description'], 'desc');
});

test('topic_published_definition and topic_subscription_definition with no match return null', () => {
  let { system } = bootSystem(LIGHT);
  assert.strictEqual(system.topic_published_definition('no/match'), null);
  assert.strictEqual(system.topic_subscription_definition('no/match'), null);
});

test('topic_subscription_definition works in non-strict mode', () => {
  let { system } = bootSystem(LIGHT);
  assert.ok(system.topic_subscription_definition('home/light/set'));
  assert.strictEqual(system.topic_subscription_is_internal('home/light/set'), false);
});

test('topic_subscription_list returns the topics', () => {
  let { system } = bootSystem(LIGHT);
  same(system.topic_subscription_list().sort(), ['home/light/get', 'home/light/set']);
});

test('entry_is_publisher_of and entry_is_subscribed_to use non strict matching', () => {
  let { system } = bootSystem(Object.assign({}, LIGHT, {
    'wild@lab': { 'publish': { 'wild/#': { 'type': 'object' } }, 'subscribe': { 'cmd/+/set': { 'description': 'x' } } },
  }));
  let light = system.entry_get('light@lab');
  let wild = system.entry_get('wild@lab');
  assert.strictEqual(system.entry_is_publisher_of(light, 'home/light'), true);
  assert.strictEqual(system.entry_is_publisher_of(light, 'home/other'), false);
  assert.strictEqual(system.entry_is_publisher_of(wild, 'wild/a/b'), true);
  assert.strictEqual(system.entry_is_subscribed_to(wild, 'cmd/x/set'), true);
  assert.strictEqual(system.entry_is_subscribed_to(wild, 'cmd/x/get'), false);
});

test('a catchall rule with no priority does not publish what the entry is subscribed to', () => {
  let { system } = bootSystem({
    'catch@lab': { 'publish': { 'base/#': {} }, 'subscribe': { 'base/set': { 'description': 'x' } } },
  });
  same(Object.keys(system.entries_publishers_of('base/set')), []);
  same(Object.keys(system.entries_publishers_of('base/other')), ['catch@lab']);
});

test('with the same priority an exact rule is chosen instead of a wildcard one, whatever the loading order', () => {
  // "first@lab" puts "#" in the indexes before the rules of "second@lab"
  let { system } = bootSystem({
    'first@lab': { 'publish': { '#': { 'type': 'object' } }, 'subscribe': { '#': { 'handler': 'on_all' } } },
    'second@lab': {
      'publish': { 'second/state': { 'type': 'object' }, '#': { 'type': 'object' } },
      'subscribe': { 'second/get': { 'response': ['second/state'], 'publish': ['second/state'] }, '#': { 'handler': 'on_all' } },
    },
  });
  let subs = system.entries_subscribed_to('second/get');
  same(Object.keys(subs).sort(), ['first@lab', 'second@lab']);
  same(subs['second@lab']['topic'], 'second/get');
  same(subs['first@lab']['topic'], '#');
  same(system.entries_subscribed_to('other/topic')['second@lab']['topic'], '#');
  let pubs = system.entries_publishers_of('second/state');
  same(pubs['second@lab']['topic'], 'second/state');
  same(pubs['first@lab']['topic'], '#');
  same(system.entries_publishers_of('other/topic')['second@lab']['topic'], '#');
  // A response is expected only from the chosen (specific) rule
  assert.strictEqual(system.subscribe_response(system.entry_get('second@lab'), new system.Message(system, 'second/get', '')), true);
  assert.strictEqual(system.topic_rule_is_exact('a/b[x|y]'), true);
  assert.strictEqual(system.topic_rule_is_exact('a/+/b'), false);
  assert.strictEqual(system.topic_rule_is_exact('a/#'), false);
  assert.strictEqual(system.topic_rule_is_exact('/^a/b$/'), false);
  // A higher priority still wins over an exact rule, and with the same priority the first rule found is kept if both are exact or both have wildcards
  assert.strictEqual(system.topic_rule_preferred('a/b', { 'description': 'x' }, '#', { 'handler': 'h' }), false);
  assert.strictEqual(system.topic_rule_preferred('a/b', { 'handler': 'h' }, '#', { 'handler': 'h' }), true);
  assert.strictEqual(system.topic_rule_preferred('#', { 'handler': 'h' }, 'a/b', { 'handler': 'h' }), false);
  assert.strictEqual(system.topic_rule_preferred('a/+', { 'handler': 'h' }, '#', { 'handler': 'h' }), false);
});

test('regexp topic rules are anchored at start, like re.match in python', () => {
  let { system } = bootSystem({
    'rx@lab': { 'publish': { '/sensor/([0-9]+)/': { 'type': 'object' } } },
  });
  assert.strictEqual(system.topic_matches('/sensor/([0-9]+)/', 'sensor/1/x')['matched'], true);
  assert.strictEqual(system.topic_matches('/sensor/([0-9]+)/', 'home/sensor/1/x')['matched'], false);
});

test('an invalid regexp in a topic rule does not break message handling', () => {
  let { system, logs } = bootSystem();
  assert.strictEqual(system.topic_matches('/(/', 'a/b')['matched'], false);
  assert.strictEqual(logs.error.length, 1);
  logs.error.length = 0;
});

test('response definitions are normalized from topic list', () => {
  let { system } = bootSystem(LIGHT);
  same(system.entry_get('light@lab').definition['subscribe']['home/light/set']['response'], [{ 'topic': 'home/light' }]);
});

//
// Messages
//

test('message matches are empty for simple topics and regexp groups otherwise', () => {
  let { system } = bootSystem(Object.assign({}, LIGHT, SENSOR));
  let simple = new system.Message(system, 'home/light', {});
  same(simple.publishedMessages()[0].matches, []);
  let regexp = new system.Message(system, 'home/sensor/12', {});
  same(regexp.publishedMessages()[0].matches, ['home/sensor/12', '12']);
  let subscribed = new system.Message(system, 'home/light/set', {});
  same(subscribed.subscribedMessages()[0].matches, []);
  assert.ok(subscribed.subscribedMessages()[0].copy().entry);
});

test('ignore_interval is handled', () => {
  let { system, receive } = bootSystem({
    'slow@lab': { 'ignore_interval': 60, 'publish': { 'a/slow': { 'type': 'object', 'events': { 'ev': "js:({ value: payload['v'] })" } } } },
  });
  receive('a/slow', '{"v": 1}');
  receive('a/slow', '{"v": 2}');
  assert.strictEqual(system.event_get('slow@lab.ev')['value'], 1);
});

//
// Events
//

test('entry.on calls the listener', () => {
  let { system, receive } = bootSystem(LIGHT);
  let got = [];
  let entry = system.entry_get('light@lab');
  entry.on('output', function(e, eventname, eventdata) { got.push([e.id, eventname, eventdata['params']['value']]); }, null, entry);
  receive('home/light', '{"state": 1}');
  same(got, [['light@lab', 'output', 1]]);
});

test('a listener can publish events without breaking the running loop', () => {
  let { system, receive } = bootSystem(Object.assign({}, LIGHT, SENSOR));
  let seen = [];
  let light = system.entry_get('light@lab');
  light.on('output', function() {
    seen.push('first');
    receive('home/sensor/1', '{"t": 20}');
  }, null, light);
  light.on('output', function() { seen.push('second'); }, null, light);
  receive('home/light', '{"state": 1}');
  same(seen, ['first', 'second']);
});

test('event_get with condition and keys', () => {
  let { system, receive } = bootSystem(Object.assign({}, LIGHT, SENSOR));
  receive('home/light', '{"state": 1, "timer": 30}');
  assert.strictEqual(system.event_get('light@lab.output(params["value"] == 1)')['timer_to'], 30);
  assert.strictEqual(system.event_get('light@lab.output(params["value"] == 2)'), null);
  assert.strictEqual(system.event_get('light@lab.output', null, ['value']), 1);
  same(system.event_get('light@lab.output', null, ['value', 'nokey', 'timer_to']), [1, null, 30]);
  assert.strictEqual(system.event_get('light@lab.output', null, ['nokey']), null);
  same(system.event_get('light@lab.nothing', null, ['a', 'b']), [null, null]);
});

test('event_get keeps string values', () => {
  let { system, receive } = bootSystem(LIGHT);
  receive('home/light', '{"state": 1}');
  assert.strictEqual(system.event_get('light@lab.output', null, ['label']), 'L1');
  same(system.event_get('light@lab.output', null, ['label', 'value']), ['L1', 1]);
  assert.strictEqual(system.event_get('light@lab.output')['label'], 'L1');
});

test('event_get_time and entry_event_get_time return the event time', () => {
  let { system, receive } = bootSystem(LIGHT);
  receive('home/light', '{"state": 1}');
  let now = system.time();
  assert.ok(Math.abs(system.event_get_time('light@lab.output') - now) <= 1);
  assert.ok(Math.abs(system.entry_event_get_time('light@lab', 'output') - now) <= 1);
});

test('changed_params does not contain event keys', () => {
  let { system, receive } = bootSystem(SENSOR);
  let got = [];
  system.on_all_events(function(entry, eventname, eventdata) { got.push(eventdata); });
  receive('home/sensor/1', '{"t": 20}');
  receive('home/sensor/1', '{"t": 21}');
  same(Object.keys(got[0]['changed_params']).sort(), ['unit', 'value']);
  same(got[1]['changed_params'], { 'value': 21 });
  same(got[1]['keys'], { 'port': '1' });
});

test('events are kept per key, and events_export/events_import round trip', () => {
  let a = bootSystem(SENSOR);
  a.receive('home/sensor/1', '{"t": 20}');
  a.receive('home/sensor/2', '{"t": 30}');
  assert.strictEqual(a.system.event_get("sensor@lab.temperature(params['port'] == '2')")['value'], 30);
  let exported = plain(a.system.events_export());
  let b = bootSystem(SENSOR);
  b.system.events_import(exported, -1);
  let port2 = b.system.event_get("sensor@lab.temperature(params['port'] == '2')");
  assert.strictEqual(port2['value'], 30);
  assert.ok(b.system.event_get_time("sensor@lab.temperature(params['port'] == '2')") < 0);
});

test('stored events replace the init event, also if already stored (time < -1)', () => {
  let { system } = bootSystem({ 'meter@lab': { 'type': 'device', 'publish': { 'home/meter': { 'type': 'object', 'events': { 'temperature': "js:({ value: payload['t'] })", 'temperature:init': { 'value:unit': 'C' }, 'humidity': "js:({ value: payload['h'] })" } } } } });
  assert.strictEqual(system.entry_event_get_time('meter@lab', 'temperature'), -1);
  system.events_import({ 'meter@lab': {
    'temperature': { '{}': { 'name': 'temperature', 'time': -100, 'params': { 'value': 20 }, 'changed_params': {}, 'keys': {} } },
    'humidity': { '{}': { 'name': 'humidity', 'time': -100, 'params': { 'value': 60 }, 'changed_params': {}, 'keys': {} } },
  } }, -1);
  assert.strictEqual(system.event_get('meter@lab.temperature')['value'], 20);
  assert.strictEqual(system.entry_event_get_time('meter@lab', 'temperature'), -100);
  assert.strictEqual(system.event_get('meter@lab.humidity')['value'], 60);
});

test('a reloaded entry keeps the received events: its init event only adds missing params', () => {
  let METER = { 'meter@lab': { 'type': 'device', 'publish': { 'home/meter': { 'type': 'object', 'events': { 'temperature': "js:({ value: payload['t'] })", 'temperature:init': { 'value:unit': 'C' }, 'humidity': "js:({ value: payload['h'] })" } } } } };
  let { system, receive } = bootSystem(METER);
  receive('home/meter', '{"t": 21, "h": 55}');
  let t = system.entry_event_get_time('meter@lab', 'temperature');
  assert.ok(t > 0);
  let changed = JSON.parse(JSON.stringify(METER));
  changed['meter@lab']['caption'] = 'Changed';
  changed['meter@lab']['publish']['home/meter']['events']['temperature:init'] = { 'value:unit': 'C', 'value:precision': 1 };
  system.entry_load(changed, false, false, false);
  assert.strictEqual(system.entry_get('meter@lab').caption, 'Changed');
  same(system.entry_event_get('meter@lab', 'temperature'), { 'value': 21, 'value:unit': 'C', 'value:precision': 1 });
  assert.strictEqual(system.entry_event_get_time('meter@lab', 'temperature'), t);
  same(system.entry_event_get('meter@lab', 'humidity'), { 'value': 55 });
});

test('exported definitions have the intervals of the published topics (clients show an entry as old after them)', () => {
  let { system } = bootSystem({ 'timed@lab': { 'type': 'device', 'publish': { 'timed/state': { 'type': 'object', 'run_interval': '12h', 'check_interval': 60, 'handler': 'x' } } } });
  let d = system.entries_definition_exportable()['timed@lab']['publish']['timed/state'];
  same([d['run_interval'], d['check_interval']], ['12h', 60]);
  assert.strictEqual('handler' in d, false);
});

test('keys_index has the same format of python: imported and received events are the same event', () => {
  let { system, receive } = bootSystem(SENSOR);
  assert.strictEqual(system.entry_event_keys_index({ 'port': '1', 'a': 2 }), '{"a": 2, "port": "1"}');
  system.events_import({ 'sensor@lab': { 'temperature': { '{"port": "1"}': { 'name': 'temperature', 'time': 100, 'params': { 'port': '1', 'value': 20 }, 'changed_params': {}, 'keys': { 'port': '1' } } } } });
  receive('home/sensor/1', '{"t": 21}');
  same(Object.keys(system.entry_events_published('sensor@lab')['temperature']), ['{"port": "1"}']);
});

test('decode references return plain objects with null for missing groups', () => {
  let { system, context } = bootSystem();
  same(system.decode_event_reference('a@b.ev'), { entry: 'a@b', event: 'ev', condition: null });
  assert.strictEqual(context.isinstance(system.decode_event_reference('a@b.ev'), 'dict'), true);
  same(system.decode_action_reference('a@b.ac(x)'), { entry: 'a@b', action: 'ac', init: 'x' });
});

test('transform references between actions and events', () => {
  let { system } = bootSystem();
  assert.strictEqual(system.transform_action_reference_to_event_reference("a@b.x-set(js: params['x'] = 1; params['y'] = 2;)"), "a@b.x(js: params['x'] == 1&& params['y'] == 2)");
  same(system.transform_action_reference_to_event_reference('a@b.x-set', true), { entry: 'a@b', event: 'x', condition: null });
  assert.strictEqual(system.transform_event_reference_to_action_reference("a@b.x(js: params['x'] == 1 && params['y'] == 2)"), "a@b.x-set(js: params['x'] = 1 ; params['y'] = 2)");
  same(system.transform_event_reference_to_action_reference('a@b', true), { entry: 'a@b', action: null, init: null });
});

test('transform from action keeps comparison operators', () => {
  let { system } = bootSystem();
  assert.strictEqual(system.transform_action_reference_to_event_reference("a@b.x-set(js: params['x'] = params['a'] == 1; params['y'] = params['b'] != 2; params['z'] = params['c'] <= 3)"), "a@b.x(js: params['x'] == params['a'] == 1&& params['y'] == params['b'] != 2&& params['z'] == params['c'] <= 3)");
});

test('listeners on an entry survive its reload, and are removed with the entry that registered them', () => {
  let defs = { 'dev@lab': { 'publish': { 'dev/state': { 'type': 'object', 'events': { 'output': "js:({ value: payload['value'] })" } } } }, 'listener@lab': {}, 'other@lab': {} };
  let { system, receive } = bootSystem(defs);
  let events = [];
  system.on_event('dev@lab.output', function(entry, eventname, eventdata) { events.push('listener:' + eventdata['params']['value']); }, system.entry_get('listener@lab'));
  system.on_event('dev@lab.output', function(entry, eventname, eventdata) { events.push('other:' + eventdata['params']['value']); }, system.entry_get('other@lab'));
  system.entry_load({ 'dev@lab': Object.assign({}, defs['dev@lab'], { 'caption': 'Changed' }) }, false, false, false);
  assert.strictEqual(system.entry_get('dev@lab').caption, 'Changed');
  receive('dev/state', '{"value": 1}');
  system.entry_unload('other@lab');
  receive('dev/state', '{"value": 2}');
  same(events, ['listener:1', 'other:1', 'listener:2']);
});

test('first published message is found without previous calls, an empty definition is a valid one', () => {
  let { system } = bootSystem({ 'dev@lab': { 'publish': { 'dev/state': { 'type': 'object' }, 'dev/#': {} }, 'subscribe': { 'dev/set/#': {} } } });
  let m = new system.Message(system, 'dev/state', {});
  assert.strictEqual(m.firstPublishedMessage().topic_rule, 'dev/state');
  let e = system.entry_get('dev@lab');
  assert.strictEqual(system.entry_is_publisher_of(e, 'dev/other'), true);
  assert.strictEqual(system.entry_is_subscribed_to(e, 'dev/set/x'), true);
  same(system.entry_topic_published_definition(e, 'dev/state'), { 'type': 'object' });
});

//
// Actions
//

test('do_action, entry_do_action and entry.do publish with action qos and retain', () => {
  let { system, client } = bootSystem(LIGHT);
  let entry = system.entry_get('light@lab');
  assert.strictEqual(system.do_action('light@lab.output-set', { 'value': 1 }), true);
  assert.strictEqual(system.entry_do_action(entry, 'output-set', { 'value': 2 }), true);
  assert.strictEqual(entry.do('output-set', { 'value': 3 }), true);
  same(client.published, [1, 2, 3].map(v => ({ topic: 'home/light/set', payload: JSON.stringify({ state: v }), qos: 1, retain: true })));
  assert.strictEqual(entry.do('unknown'), false);
});

test('an action with no payload publishes an empty message', () => {
  let { system, client } = bootSystem(LIGHT);
  assert.strictEqual(system.entry_get('light@lab').do('output-get'), true);
  same(client.published, [{ topic: 'home/light/get', payload: '', qos: 0, retain: false }]);
});

test('do_action_lambda uses the entry as default', () => {
  let { system, client } = bootSystem(LIGHT);
  let action = system.do_action_lambda(system.entry_get('light@lab'));
  assert.strictEqual(action('.output-set', { 'value': 1 }), true);
  assert.strictEqual(client.published.length, 1);
});

test('action reference init code is applied', () => {
  let { system, client } = bootSystem(LIGHT);
  assert.strictEqual(system.do_action("light@lab.output-set(params['value'] = 5)", {}), true);
  same(JSON.parse(client.published[0].payload), { state: 5 });
});

test('if_event_not_match skips the action only if the event matches', () => {
  let { system, client, receive } = bootSystem(LIGHT);
  receive('home/light', '{"state": 1}');
  assert.strictEqual(system.do_action('light@lab.output-set', { 'value': 1 }, null, 'light@lab.output'), true);
  assert.strictEqual(client.published.length, 0);
  receive('home/light', '{"state": 1}');
  assert.strictEqual(system.do_action('light@lab.output-set', { 'value': 2 }, null, 'light@lab.output'), true);
  assert.strictEqual(client.published.length, 1);
  receive('home/light', '{"state": 1}');
  assert.strictEqual(system.do_action('light@lab.output-set(params["value"] = 1)', {}, null, true), true);
});

test('an action invalidates the event cache', () => {
  let { system, receive } = bootSystem(LIGHT);
  receive('home/light', '{"state": 1}');
  assert.ok(system.event_get('light@lab.output'));
  system.do_action('light@lab.output-set', { 'value': 2 });
  assert.strictEqual(system.event_get('light@lab.output'), null);
});

test('entry.publish uses the default topic and response callbacks', async () => {
  let { system, client, receive } = bootSystem(LIGHT);
  let entry = system.entry_get('light@lab');
  system.entry_publish_current_default_topic('home/light/set');
  let responses = [];
  entry.publish('', { 'state': 1 }, null, null, function(e, id, message, final) { responses.push([message.topic, final]); });
  assert.strictEqual(client.published[0].topic, 'home/light/set');
  receive('home/light', '{"state": 1}');
  same(responses, [['home/light', true]]);
  system.destroy();
});

test('no_response_callback is called when the response does not arrive', async () => {
  let { system } = bootSystem(Object.assign({}, LIGHT, {
    'quick@lab': { 'subscribe': { 'q/set': { 'response': [{ 'topic': 'q/state', 'duration': 0 }] } } },
  }));
  let entry = system.entry_get('quick@lab');
  let missing = [];
  entry.publish('q/set', 'x', null, null, null, function(e, id, message) { missing.push(message.topic); });
  await sleep(1100);
  same(missing, ['q/set']);
  system.destroy();
});

test('subscribe_response returns false if no response is declared', () => {
  let { system } = bootSystem(LIGHT);
  let message = new system.Message(system, 'not/declared', null);
  assert.strictEqual(system.subscribe_response(system.entry_get('light@lab'), message, function() {}), false);
});

//
// Scripting
//

test('script_eval has the python signature, and scripts have their helpers', () => {
  let { context, system } = bootSystem();
  let sc = new context.AutomatoScriptingJs(system, {});
  assert.strictEqual(sc.script_eval('js: a + 1', { 'a': 1 }, true, true), 2);
  assert.strictEqual(sc.script_eval('js: uniqid().split(":")[0]'), 'client');
  assert.strictEqual(sc.script_eval('js: array_sum([1, 2, null])'), 3);
  assert.strictEqual(sc.script_eval('js: array_sum([1.26, 1.26], 1)'), 2.5);
});

test('script_exec returns only the requested variables', () => {
  let { context, system } = bootSystem();
  let sc = new context.AutomatoScriptingJs(system, {});
  same(sc.script_exec('js: a = 2; b = 3;', { 'a': 1, 'b': 1 }, ['a']), { 'a': 2 });
  assert.strictEqual(sc.script_exec('js: a = 2;', { 'a': 1 })['a'], 2);
});

test('nan_remove, len and read_duration', () => {
  let context = createContext();
  assert.strictEqual(context.nan_remove('text'), 'text');
  assert.strictEqual(context.nan_remove(NaN), null);
  same(context.nan_remove({ 'a': NaN, 'b': 'x', 'c': [NaN, 1] }), { 'a': null, 'b': 'x', 'c': [null, 1] });
  assert.strictEqual(context.len(null), 0);
  assert.strictEqual(context.read_duration('2m'), 120);
});

//
// Notifications
//

test('notifications are built from message definition', () => {
  let { system } = bootSystem(LIGHT);
  let pm = new system.Message(system, 'home/light', { 'state': 1 }).publishedMessages()[0];
  assert.strictEqual(pm.notificationString(), 'Light is 1');
  assert.strictEqual(pm.notificationLevelString(), 'info');
});

test('notifications: the level of a matching notify_if wins over the notify_change_level of the definition', () => {
  let { system } = bootSystem({
    'alarm@test': {
      'notify_change_level': 'info', // Entry level, copied to every topic rule
      'publish': {
        'alarm/status': { 'type': 'object', 'notify': 'State: {payload[state]}', 'notify_level': 'debug',
          'notify_if': { "js:payload['state'] == 'fired'": { 'notify_level': 'critical' } } },
        'alarm/both': { 'type': 'object', 'notify': 'State: {payload[state]}', 'notify_level': 'debug', 'notify_change_level': 'info',
          'notify_if': { "js:payload['state'] == 'fired'": { 'notify_level': 'warn', 'notify_change_level': 'critical' } } },
        'alarm/next': { 'type': 'object', 'notify': 'State: {payload[state]}', 'notify_level': 'debug', 'notify_change_level': 'info',
          'notify_if': { "js:payload['state'] == 'fired'": { 'notify_next_level': 'warn' } } },
      },
    },
  });
  let levels = (topic, states) => states.map(s => new system.Message(system, topic, { 'state': s }).publishedMessages()[0].notificationLevelString());
  same(levels('alarm/status', ['armed', 'armed', 'disarmed', 'fired', 'fired', 'disarmed']), ['debug', 'debug', 'info', 'critical', 'critical', 'info']);
  same(levels('alarm/both', ['armed', 'fired', 'fired', 'disarmed']), ['debug', 'critical', 'warn', 'info']);
  // notify_if without notify_level: the change level of the definition is used, then the next message has the "next" level
  same(levels('alarm/next', ['armed', 'fired', 'fired', 'armed', 'armed']), ['debug', 'info', 'warn', 'warn', 'debug']);
});

test('notifications: type (problem, recovery, event), cancelled by a rule that sets only the level', () => {
  let { system } = bootSystem({
    'sensor@test': {
      'notify_type': 'event', // Entry level, copied to the topic rules without their own level or type
      'publish': {
        'type/health': { 'type': 'object', 'notify': '{payload[state]}', 'notify_type': 'recovery',
          'notify_if': { "js:payload['state'] == 'dead'": { 'notify_level': 'warn', 'notify_type': 'problem', 'notify_next_level': 'warn' } } },
        'type/sensor': { 'type': 'object', 'notify': '{payload[state]}', 'notify_level': 'debug',
          'notify_if': { "js:'vibration' in payload": { 'notify_level': 'warn', 'notify_type': 'event' }, "js:'tamper' in payload": { 'notify_level': 'critical' } } },
        'type/entry': { 'type': 'object', 'notify': '{payload[state]}', 'notify_if': { "js:payload['state'] == 'x'": { 'notify_level': 'critical' } } },
      },
    },
  });
  let types = (topic, payloads) => payloads.map(p => new system.Message(system, topic, Object.assign({ 'state': 'x' }, p)).publishedMessages()[0]).map(pm => [pm.notificationLevelString(), pm.notificationType()]);
  same(types('type/health', [{ 'state': 'alive' }, { 'state': 'dead' }, { 'state': 'alive' }]), [['info', 'recovery'], ['warn', 'problem'], ['warn', 'recovery']]);
  same(types('type/sensor', [{}, { 'vibration': 1 }, { 'vibration': 1, 'tamper': 1 }, { 'tamper': 1 }]), [['debug', null], ['warn', 'event'], ['critical', null], ['critical', null]]);
  same(types('type/entry', [{ 'state': 'y' }, {}]), [['info', 'event'], ['critical', null]]);
});

test('notifications ignore a "notify" that is not a string, and parse list contexts', () => {
  let { system } = bootSystem({
    'no@lab': { 'publish': { 'n/o': { 'type': 'object', 'notify': true } } },
    'list@lab': { 'publish': { 'n/l': { 'type': 'object', 'notify': '{payload[1]}' } } },
  });
  assert.strictEqual(new system.Message(system, 'n/o', {}).publishedMessages()[0].notificationString(), null);
  assert.strictEqual(new system.Message(system, 'n/l', ['a', 'b']).publishedMessages()[0].notificationString(), 'b');
});

//
// Mqtt
//

test('credentials are sent only if configured', () => {
  let anonymous = bootSystem();
  assert.ok(!('username' in anonymous.client.options));
  assert.ok(!('password' in anonymous.client.options));
  let auth = bootSystem({}, { 'mqtt': { 'broker_user': 'u', 'broker_pass': 'p' } });
  assert.strictEqual(auth.client.options.username, 'u');
  assert.strictEqual(auth.client.options.password, 'p');
});

test('broker_path is added to the url, with a leading slash', () => {
  assert.strictEqual(bootSystem({}, { 'mqtt': { 'broker_protocol': 'wss', 'broker_host': 'h', 'broker_port': 443 } }).client.url, 'wss://h:443');
  assert.strictEqual(bootSystem({}, { 'mqtt': { 'broker_protocol': 'wss', 'broker_host': 'h', 'broker_port': 443, 'broker_path': '/mqtt' } }).client.url, 'wss://h:443/mqtt');
  assert.strictEqual(bootSystem({}, { 'mqtt': { 'broker_protocol': 'wss', 'broker_host': 'h', 'broker_port': 443, 'broker_path': 'mqtt' } }).client.url, 'wss://h:443/mqtt');
});

test('empty writes are not sent to the stream, even after the stream is rebuilt', () => {
  let context = createContext();
  let writes = [];
  let streamNumber = 0;
  let client = {
    stream: null,
    _setupStream() {
      let number = ++streamNumber;
      this.stream = { write(chunk) { writes.push([number, chunk]); return 'written'; } };
    },
  };
  client._setupStream();
  let broker = new context.AutomatoMqtt({});
  broker._skipEmptyWrites(client);
  assert.strictEqual(client.stream.write('a'), 'written');
  assert.strictEqual(client.stream.write(''), true);
  assert.strictEqual(client.stream.write(Buffer.alloc(0)), true);
  client._setupStream();
  client.stream.write('b');
  client.stream.write('');
  same(writes, [[1, 'a'], [2, 'b']]);
});

test('connection phases follow the real state of the connection', () => {
  let { system, client } = bootSystem();
  let broker = system.broker();
  assert.strictEqual(broker.connected, 2);
  assert.ok(broker.connected_since > 0);
  client.brokerSends('a/b', 'x');
  assert.strictEqual(broker.connected, 3);
  client.brokerCloses();
  assert.strictEqual(broker.connected, 0);
  assert.strictEqual(broker.connected_since, 0);
  client.brokerReconnecting();
  assert.strictEqual(broker.connected, 1);
  client.brokerConnects();
  assert.strictEqual(broker.connected, 2);
});

test('the init callback is called at every connection', () => {
  let context = createContext();
  let system = new context.AutomatoSystem({});
  system.set_config({ 'name': 'client', 'mqtt': {} });
  system.boot();
  let connections = 0;
  system.init(function() { connections ++; });
  let client = context.clients[0];
  client.brokerConnects();
  client.brokerCloses();
  client.brokerReconnecting();
  client.brokerConnects();
  assert.strictEqual(connections, 2);
});

test('messages published while disconnected are queued and sent at reconnection', () => {
  let { system, client } = bootSystem(LIGHT);
  client.brokerCloses();
  system.do_action('light@lab.output-set', { 'value': 1 });
  system.do_action('light@lab.output-set', { 'value': 2 });
  assert.strictEqual(client.published.length, 0);
  client.brokerReconnecting();
  client.brokerConnects();
  same(client.published, [{ topic: 'home/light/set', payload: JSON.stringify({ state: 2 }), qos: 1, retain: true }]);
  assert.strictEqual(system.broker().disconnect_queue.length, 0);
});

test('disconnect resets the state', () => {
  let { system } = bootSystem();
  system.broker().disconnect();
  assert.strictEqual(system.broker().connected, 0);
});

test('topic_filter_ignore ignores only matching topics', () => {
  let { system, client } = bootSystem({}, { 'mqtt': { 'topic_filter_ignore': ['ignored/#', '/^rx[0-9]$/'] } });
  let queue = system.broker().mqtt_communication_queue;
  client.brokerSends('ignored/a', 'x');
  client.brokerSends('rx1', 'x');
  assert.strictEqual(queue.length, 0);
  client.brokerSends('other/a', 'x');
  assert.strictEqual(queue.length, 1);
  queue.length = 0;
});

test('specific topics are subscribed and dispatched, and queue delay is tracked', async () => {
  let context = createContext();
  let broker = new context.AutomatoMqtt({ time() { return Math.floor(Date.now() / 1000); }, timems() { return Date.now(); } });
  let got = [];
  broker.init({
    'subscribe': {
      'a/+': function(topic, source, payload) { got.push(['a', topic, payload]); },
      '/^b([0-9])$/': function(topic, source, payload, qos, retain, matches) { got.push(['b', matches[1]]); },
      '/^nomatch$/': function() { got.push(['nomatch']); },
      '[else]': function(topic) { got.push(['else', topic]); },
    },
    'client_id_random_postfix': false,
  });
  broker.connect();
  let client = context.clients[0];
  client.brokerConnects();
  same(client.subscribed, ['a/+', '/^b([0-9])$/', '/^nomatch$/']);
  client.brokerSends('a/x', '{"v": 1}');
  client.brokerSends('b1', 'y');
  client.brokerSends('c', 'z');
  await sleep(250);
  got.sort((x, y) => x[0] < y[0] ? -1 : 1);
  same(got, [['a', 'a/x', { 'v': 1 }], ['b', '1'], ['else', 'c']]);
  broker.mqtt_communication_recent_delay = 0;
  client.emit('message', 'a/y', Buffer.from('1'), { retain: false, qos: 0 });
  broker.mqtt_communication_queue[0]['timems'] -= 2000;
  await sleep(250);
  assert.ok(broker.queueDelay() >= 2000);
  broker.destroy();
});

test('payload decoding follows python rules', () => {
  let { system } = bootSystem();
  let broker = system.broker();
  same(broker._decodePayload('{"a": 1}'), { 'a': 1 });
  same(broker._decodePayload('[1]'), [1]);
  assert.strictEqual(broker._decodePayload('{not closed'), '{not closed');
  assert.strictEqual(broker._decodePayload('21.5'), '21.5');
  assert.strictEqual(broker._timePayload('2020-01-02T03:04:05'), Math.floor(new Date('2020-01-02T03:04:05').getTime() / 1000));
  assert.strictEqual(broker._timePayload('1600000000000'), 1600000000);
  assert.strictEqual(broker._timePayload('text'), null);
});

test('mqtt queue: the thread sleeps with no messages, and wakes up in order when they arrive', async () => {
  let { system, client } = bootSystem();
  let topics = [];
  system.on_message(m => topics.push(m.topic));
  await sleep(5);
  assert.strictEqual(typeof system.broker().mqtt_communication_wake, 'function');
  for (let i = 0; i < 5; i ++)
    client.brokerSends('queue/' + i, '1');
  await Promise.resolve();
  await Promise.resolve();
  same(topics, ['queue/0', 'queue/1', 'queue/2', 'queue/3', 'queue/4']);
  assert.strictEqual(typeof system.broker().mqtt_communication_wake, 'function');
});

test('mqtt queue: a long queue leaves time to the browser, without losing the order', async () => {
  let { system, client } = bootSystem();
  let topics = [], turns = 0, running = true;
  system.on_message(m => topics.push(m.topic));
  (function turn() { if (running) { turns ++; setImmediate(turn); } })();
  await sleep(5);
  system.broker().mqtt_communication_batch_ms = 0;
  let before = turns;
  for (let i = 0; i < 50; i ++)
    client.brokerSends('queue/' + i, '1');
  while (topics.length < 50)
    await sleep(1);
  running = false;
  same(topics, Array.from({ length: 50 }, (v, i) => 'queue/' + i));
  assert.ok(turns - before >= 5, 'other tasks must run while the queue is processed, they were ' + (turns - before));
});

test('mqtt queue: destroy stops the thread', async () => {
  let { system, client } = bootSystem();
  let topics = [];
  system.on_message(m => topics.push(m.topic));
  await sleep(5);
  system.broker().destroy();
  assert.strictEqual(system.broker().mqtt_communication_wake, null);
  client.brokerSends('queue/late', '1');
  await sleep(5);
  same(topics, []);
});

test('scripts: names of the page are hidden, and the context works as usual', () => {
  let { system } = bootSystem();
  global.automato_test_global = 'page';
  try {
    let scripting = new AutomatoScriptingJs(system, { 'automato_test_global': true });
    assert.strictEqual(scripting.script_eval("js:typeof automato_test_global"), 'undefined');
    assert.strictEqual(scripting.script_eval("js:automato_test_global", { 'automato_test_global': 5 }), 5);
    let context = { 'a': 1, 'gone': 1 };
    scripting.script_exec("js:a = 2; automato_test_global = 7; gone = undefined;", context);
    same(context, { 'a': 2, 'automato_test_global': 7 });
    assert.strictEqual(scripting.script_eval("js:typeof automato_test_global"), 'undefined');
    assert.strictEqual(global.automato_test_global, 'page');
  } finally {
    delete global.automato_test_global;
  }
});

test('topic cache: the purge starts at the same size, with topics and payloads', () => {
  let { system } = bootSystem();
  let index = { 'a/#': { 'entries': [] }, 'b/#[js: payload == "x"]': { 'entries': [] } };
  system.topic_cache_reset();
  system.INDEX_TOPIC_CACHE_MAXSIZE = 3;
  for (let i = 0; i < 20; i ++) {
    system.topic_cache_find(index, 'test', 'a/' + i);
    let keys = Object.keys(system.index_topic_cache['data']['test']);
    assert.strictEqual(system.index_topic_cache_size['test'], keys.length);
    assert.ok(keys.length <= 4, 'size is ' + keys.length);
  }
  system.topic_cache_reset();
  system.INDEX_TOPIC_CACHE_MAXSIZE = 100;
  for (let i = 0; i < 3; i ++)
    system.topic_cache_find(index, 'test', 'b/1', 'v' + i);
  assert.strictEqual(system.index_topic_cache_size['test'], Object.keys(system.index_topic_cache['data']['test']).length);
  system.topic_cache_find(index, 'test', 'b/1', 'v0');
  assert.strictEqual(system.index_topic_cache['hits'], 1);
  system.topic_cache_reset();
  same(system.index_topic_cache_size, {});
});

//
// Call alignment with python core
//

const JS_ONLY = {
  'system': ['Entry', 'Message', 'PublishedMessage', 'SubscribedMessage', 'set_config', '_topic_matches_for_message', '_re_groupdict', '_topic_cache_store'],
  'mqtt': ['_onReconnect', '_skipEmptyWrites', 'cachePrint', '_mqtt_communication_thread_stop', '_mqtt_communication_push', '_mqtt_communication_notify', '_mqtt_communication_wait', '_mqtt_communication_yield'],
};
const PY_ONLY = {
  'system': ['_on_mqtt_message_process', '_topic_rule_parse', '_topic_cache_payload_key'], // python only: thread-local current message reset, topic rules parse cache (performance on slow nodes)
  'mqtt': ['_magicCast', 'getLogger', '_mqtt_communication_process', '_mqtt_communication_delay_update'],
};
const DIFFERENT_PARAMS = {
  'system': { 'entry_definition_add_default': 'default is a reserved word in js', 'entry_get': 'obsolete parameter "local" is ignored in python' },
  'mqtt': { '_onConnect': 'callback of the library', '_onDisconnect': 'callback of the library', '_onMessage': 'callback of the library', '_mqtt_communication_thread': 'in python the thread is bound to its queue', 'get': 'default is a reserved word in js', 'getTime': 'default is a reserved word in js' },
};

function pyFunctions(source) {
  let res = {};
  for (let m of source.matchAll(/^( *)def ([a-zA-Z_0-9]+)\(([^)]*)\)/gm))
    if (m[1].length <= 2 && m[2] != '__init__' && !(m[1].length == 2 && ['copy', 'events', 'publishedMessages', 'firstPublishedMessage', 'subscribedMessages', 'notificationString', 'notificationLevel', 'notificationLevelString', 'notificationType', '_notificationBuild', '_refresh_definition_based_properties'].includes(m[2])))
      res[m[2]] = paramNames(m[3], 'self');
  return res;
}

function jsFunctions(source) {
  let res = {};
  for (let m of source.matchAll(/^ {2}this\.([a-zA-Z_0-9]+) = (?:async )?function\s*\(([^)]*)\)/gm))
    res[m[1]] = paramNames(m[2]);
  return res;
}

function paramNames(params, skip) {
  return params.split(',').map(p => p.split('=')[0].trim()).filter(p => p && p != skip);
}

function compareApi(module, py, js) {
  let problems = [];
  for (let name in py)
    if (!(name in js) && !(PY_ONLY[module] || []).includes(name))
      problems.push(name + ' missing in js');
  for (let name in js)
    if (!(name in py) && !(JS_ONLY[module] || []).includes(name))
      problems.push(name + ' missing in python');
  for (let name in py)
    if (name in js && py[name].join() != js[name].join() && !(name in (DIFFERENT_PARAMS[module] || {})))
      problems.push(name + ': python(' + py[name] + ') js(' + js[name] + ')');
  return problems;
}

test('payload_transfer copies keys from a list or a dict (an empty name keeps the key), and generates events', () => {
  let { system, receive } = bootSystem({
    'inverter@lab': { 'publish': { 'inv/data': { 'type': 'object', 'events': {
      'energy': [
        "js:payload_transfer({'port': 'ac'}, payload, {'current': '', 'power_ac': 'power'})",
        "js:payload_transfer({'port': 'dc'}, payload, {'power_dc': 'power'})",
      ],
      'stats': "js:payload_transfer({'port': 'inv'}, payload, ['status', 'model'])",
      'temperature': "js:payload_transfer({'port': 'inv'}, payload, {'temp': 'value'})",
    } } } },
  });
  receive('inv/data', '{"current": 1.5, "power_ac": 300, "power_dc": 310, "status": 4, "temp": 35}');
  same(system.event_get('inverter@lab.energy(js:params["port"] == "ac")'), { 'port': 'ac', 'current': 1.5, 'power': 300 });
  same(system.event_get('inverter@lab.energy(js:params["port"] == "dc")'), { 'port': 'dc', 'power': 310 });
  same(system.event_get('inverter@lab.stats'), { 'port': 'inv', 'status': 4 });
  same(system.event_get('inverter@lab.temperature'), { 'port': 'inv', 'value': 35 });
  receive('inv/data', '{"power_ac": 500}');
  same(system.event_get('inverter@lab.energy(js:params["port"] == "ac")')['power'], 500);
});

for (let module of ['system', 'mqtt'])
  test('functions and parameters are aligned with python: ' + module, () => {
    let pyPath = path.join(__dirname, '..', '..', 'automato-core-py', 'src', 'automato', 'core', module + '.py');
    let jsPath = path.join(__dirname, '..', 'src', 'automato', 'core', module + '.js');
    assert.ok(fs.existsSync(pyPath), 'automato-core-py must be a sibling of automato-core-js');
    same(compareApi(module, pyFunctions(fs.readFileSync(pyPath, 'utf8')), jsFunctions(fs.readFileSync(jsPath, 'utf8'))), []);
  });

test('version: MAJOR.MINOR is the same of the python core', () => {
  assert.ok(/^\d+\.\d+\.\d+$/.test(AUTOMATO_CORE_VERSION), AUTOMATO_CORE_VERSION);
  same(automato_core_api_level('1.2.3'), '1.2');
  same(automato_core_api_level('1'), null);
  let pyPath = path.join(__dirname, '..', '..', 'automato-core-py', 'src', 'automato', 'core', 'version.py');
  assert.ok(fs.existsSync(pyPath), 'automato-core-py must be a sibling of automato-core-js');
  let m = fs.readFileSync(pyPath, 'utf8').match(/^VERSION\s*=\s*'([^']+)'/m);
  assert.ok(m, 'VERSION not found in version.py');
  same(automato_core_api_level(m[1]), automato_core_api_level());
});

test('an error in a listener or in a handler does not stop the others', () => {
  let { system, receive } = bootSystem({ 'dev@lab': { 'publish': { 'dev/s': { 'events': { 'st': 'js:({ value: payload })' } } } }, 'l@lab': {} });
  let seen = [];
  let ref = system.entry_get('l@lab');
  system.on_event('dev@lab.st', () => { throw new Error('x'); }, ref);
  system.on_event('dev@lab.st', () => { seen.push('listener'); }, ref);
  system.on_message(() => { throw new Error('x'); });
  system.on_message(() => { seen.push('message'); });
  receive('dev/s', 'on');
  same(seen, ['listener', 'message']);
});

test('topic cache: a search without payload does not change the result of the ones with it', () => {
  let { system } = bootSystem({ 'dev@lab': { 'publish': { 'd/s[on]': { 'description': 'on' }, 'd/s[js:payload == "off"]': { 'description': 'off' } } } });
  assert.strictEqual(system.topic_published_definition('d/s')['description'], 'on');
  assert.strictEqual(system.topic_published_definition('d/s', 'off')['description'], 'off');
  assert.strictEqual(system.topic_published_definition('d/s', 'on')['description'], 'on');
  assert.strictEqual(system.topic_published_definition('d/s', 'other'), null);
});

test('entry_event_get returns the most recent event, also with stored ones', () => {
  let { system } = bootSystem({ 'dev@lab': { 'events': { 'st:keys': ['port'] }, 'publish': { 'dev/s': { 'events': { 'st': 'js:({})' } } } } });
  let ev = (port, time) => ({ 'name': 'st', 'time': time, 'params': { 'port': port }, 'changed_params': {}, 'keys': { 'port': port } });
  system.events_import({ 'dev@lab': { 'st': { 'a': ev('a', -1700000000), 'b': ev('b', -1700000500), 'c': ev('c', -1) } } });
  assert.strictEqual(system.event_get('dev@lab.st')['port'], 'b');
  system.events_import({ 'dev@lab': { 'st': { 'd': ev('d', 0) } } });
  assert.strictEqual(system.event_get('dev@lab.st')['port'], 'd');
  system.events_import({ 'dev@lab': { 'st': { 'e': ev('e', 1600000000) } } });
  assert.strictEqual(system.event_get('dev@lab.st')['port'], 'e');
});

test('grouped events are removed with their entry', () => {
  let { system } = bootSystem({ 'dev@lab': { 'publish': { 'dev/s': { 'events': { 'st': 'js:({ value: payload })', 'st:group': 5 } } } } });
  assert.ok('dev@lab.st' in system.events_groups);
  system.entry_unload('dev@lab');
  same(system.events_groups, {});
});

test('a response subscription ends when all the responses are received: its id can be used again', () => {
  let { system, receive } = bootSystem({ 'dev@lab': { 'publish': { 'dev/s': {} }, 'subscribe': { 'dev/set': { 'response': ['dev/s'] } } } });
  let e = system.entry_get('dev@lab');
  let sub = () => system.subscribe_response(e, new system.Message(system, 'dev/set', '1'), () => {}, null, 'x');
  assert.strictEqual(sub(), true);
  assert.strictEqual(sub(), false);
  receive('dev/s', '1');
  system._subscription_timer_step();
  assert.strictEqual(sub(), true);
});

test('dict_merge joins lists only if requested, like python', () => {
  same(dict_merge({ a: [1, 2] }, { a: [3] }), { a: [3] });
  same(dict_merge({ a: [1, 2], b: { c: [1] } }, { a: [3], b: { c: [2] } }, 2), { a: [1, 2, 3], b: { c: [2] } });
  same(dict_merge({ a: { b: [1] } }, { a: { b: [2] } }, -1), { a: { b: [1, 2] } });
});

test('strftime uses the local date, and 0 is a valid value', () => {
  same(strftime('%F %k %w', new Date(2026, 0, 4, 0, 30)), '2026-01-04 0 0');
  same(strftime('%F', new Date(2026, 0, 4, 23, 30)), '2026-01-04');
  same(round(null, 1), null);
  same(round(1.25, 1), 1.3);
});

test('topicMatchesMQTT follows the rules of the protocol', () => {
  let { system } = bootSystem({});
  let mqtt = system.broker();
  for (let [pattern, topic, res] of [['#', 'a/b', true], ['a/#', 'a', true], ['a/#', 'ab', false], ['a/+/c', 'a/b/c', true], ['a/+/c', 'a//c', true], ['a/+', 'a/b/c', false],
      ['a.b', 'axb', false], ['a(b', 'a(b', true], ['#', '$SYS/x', false], ['$SYS/#', '$SYS/x', true]])
    assert.strictEqual(mqtt.topicMatchesMQTT(pattern, topic), res, pattern + ' ' + topic);
});

test('recursive sort reaches the objects in arrays: an entry with only a different order of keys is not reloaded', () => {
  let { system } = bootSystem();
  let a = { 'x': [{ 'b': 1, 'a': 2 }, [{ 'd': 3, 'c': 4 }]] };
  let b = { 'x': [{ 'a': 2, 'b': 1 }, [{ 'c': 4, 'd': 3 }]] };
  assert.strictEqual(json_sorted_encode(a, true), '{"x":[{"a":2,"b":1},[{"c":4,"d":3}]]}');
  assert.strictEqual(data_signature(a), data_signature(b));
  assert.deepStrictEqual(Object.keys(a['x'][0]), ['b', 'a']);
  assert.notStrictEqual(data_signature({ 'x': [{ 'a': 1 }, { 'a': 2 }] }), data_signature({ 'x': [{ 'a': 2 }, { 'a': 1 }] }));
  assert.strictEqual(json_sorted_encode(a), '{"x":[{"b":1,"a":2},[{"d":3,"c":4}]]}');

  let unloaded = [];
  system.on_entry_unload(function(entry) { unloaded.push(entry.id); });
  system.entry_load({ 'list@lab': Object.assign({ 'type': 'item' }, a) }, false, false, false);
  system.entry_load({ 'list@lab': Object.assign({ 'type': 'item' }, b) }, false, false, false);
  same(unloaded, []);
});

//
// Runner
//

(async function() {
  let filter = process.argv[2];
  let failed = 0, run = 0;
  for (let t of tests) {
    if (filter && t.name.indexOf(filter) < 0)
      continue;
    run ++;
    try {
      await t.fn();
      realConsole.log('ok   - ' + t.name);
    } catch (e) {
      failed ++;
      realConsole.log('FAIL - ' + t.name + '\n       ' + String(e.stack || e).split('\n').slice(0, 12).join('\n       '));
    }
  }
  realConsole.log('\n' + (run - failed) + '/' + run + ' passed');
  process.exit(failed ? 1 : 0);
})();
