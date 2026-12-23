// What the test-push button tells you.
//
// This exists because the failure mode is a lie, not a crash. FCM reports a
// message as accepted for a phone whose notifications Android has switched
// off, and the server cannot see that — so every "nothing arrived" case has to
// be distinguished by what the server DID say, and a result object that
// flattens six causes into "failed" throws that away.

import 'package:flutter_test/flutter_test.dart';
import 'package:nova/api/engine.dart';

void main() {
  test('a reached phone reads as sent, in words and in the flag', () {
    final r = PushTestResult.fromJson(
        {'ok': true, 'sent': 1, 'devices': 1, 'dead': 0, 'why': []});
    expect(r.ok, isTrue);
    expect(r.summary, contains('1 phone'));
  });

  test('two phones are not "1 phone"', () {
    final r = PushTestResult.fromJson(
        {'ok': true, 'sent': 2, 'devices': 2, 'dead': 0, 'why': []});
    expect(r.summary, contains('2 phones'));
  });

  test('the server reason is the headline, not a generic failure', () {
    final r = PushTestResult.fromJson({
      'ok': false,
      'sent': 0,
      'devices': 0,
      'dead': 0,
      'why': ['no usable FCM service account at /var/www/nova-mailer/fcm-service-account.json'],
    });
    expect(r.ok, isFalse);
    expect(r.summary, contains('service account'),
        reason: 'the cause is the whole point of running the test');
  });

  test('a success can still carry a warning about a dead token', () {
    final r = PushTestResult.fromJson({
      'ok': true,
      'sent': 2,
      'devices': 3,
      'dead': 1,
      'why': ['1 of 3 registered token(s) were dead and have been removed'],
    });
    // It worked AND there is something to say. Neither cancels the other.
    expect(r.ok, isTrue);
    expect(r.dead, 1);
    expect(r.why, isNotEmpty);
  });

  test('a failure with no reason given does not pretend to explain', () {
    final r = PushTestResult.fromJson(
        {'ok': false, 'sent': 0, 'devices': 0, 'dead': 0, 'why': []});
    expect(r.summary, contains('no reason'));
  });

  test('a malformed or empty body is not read as success', () {
    // A 502 from nginx with an HTML body parses to nothing. Defaulting ok to
    // true there would report a delivered push on a dead server.
    final r = PushTestResult.fromJson(const {});
    expect(r.ok, isFalse);
    expect(r.sent, 0);
    expect(r.devices, 0);
  });

  test('numbers arriving as doubles still count', () {
    // JSON gives no integer type; a 1.0 from any layer must not become 0.
    final r = PushTestResult.fromJson(
        {'ok': true, 'sent': 1.0, 'devices': 2.0, 'dead': 0.0, 'why': []});
    expect(r.sent, 1);
    expect(r.devices, 2);
  });
}
