import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pickZone } from '../public/audio.js';

const DIR = new URL('../public/piano/', import.meta.url);
const list = JSON.parse(fs.readFileSync(new URL('samples.json', DIR), 'utf8'));

test('피아노 샘플: 21~108 모든 건반과 세기 1~127을 빠짐없이, 한 구간씩 덮는다', () => {
  for (let m = 21; m <= 108; m++) {
    for (let v = 1; v <= 127; v++) {
      const hits = list.zones.filter((z) => m >= z.key[0] && m <= z.key[1] && v >= z.vel[0] && v <= z.vel[1]);
      assert.equal(hits.length, 1, `midi ${m} vel ${v}`);
    }
  }
});

test('피아노 샘플: 목록의 파일이 모두 있고, 음정 차이가 3반음 안이다', () => {
  for (const z of list.zones) {
    assert.ok(fs.statSync(new URL(z.file, DIR)).size > 1000, z.file);
    assert.ok(Math.abs(z.root - (z.key[0] + z.key[1]) / 2) <= 1.5, z.file);
    assert.ok([22050, 44100].includes(z.rate), z.file);
    assert.ok(z.gain > 0.5 && z.gain < 2.5, z.file);
  }
  assert.ok(list.release > 0.1 && list.release < 3);
  assert.ok(fs.existsSync(new URL('LICENSE.txt', DIR)));
});

test('pickZone: 건반과 세기에 맞는 샘플', () => {
  const zones = [
    { key: [59, 61], vel: [0, 73], file: 'soft' },
    { key: [59, 61], vel: [74, 127], file: 'loud' },
    { key: [62, 64], vel: [0, 127], file: 'up' },
  ];
  assert.equal(pickZone(zones, 60, 40).file, 'soft');
  assert.equal(pickZone(zones, 60, 73.4).file, 'soft');
  assert.equal(pickZone(zones, 61, 74).file, 'loud');
  assert.equal(pickZone(zones, 60, 200).file, 'loud');
  assert.equal(pickZone(zones, 63, 1).file, 'up');
  assert.equal(pickZone(zones, 70, 90), undefined); // 없으면 합성음으로
});
