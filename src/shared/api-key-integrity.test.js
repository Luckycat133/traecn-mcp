'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ApiKeyManager } = require('./api-key-manager');

test('permission input and returned metadata are independent snapshots',()=>{
  const manager=new ApiKeyManager();
  const permissions=['read'];
  const {key,keyId,permissions:created}=manager.createKey({permissions});
  permissions.push('write');
  created.push('delegate');
  manager.getKey(keyId).permissions.push('admin');
  manager.listKeys()[0].permissions.pop();
  manager.validateKey(key).permissions.push('write');
  assert.deepEqual(manager.getKey(keyId).permissions,['read']);
  assert.equal(manager.hasPermission(keyId,'write'),false);
});

test('administrative permission updates validate all fields atomically',()=>{
  const manager=new ApiKeyManager();
  const {keyId}=manager.createKey({name:'Original'});
  assert.throws(()=>manager.updateKey(keyId,{name:'Changed',permissions:['read','unknown']}));
  assert.deepEqual(manager.getKey(keyId).permissions,['read']);
  assert.equal(manager.getKey(keyId).name,'Original');
  assert.throws(()=>manager.createKey({permissions:'read'}));
  assert.throws(()=>manager.updateKey(keyId,{permissions:['write'],expiresInDays:NaN}));
  assert.deepEqual(manager.getKey(keyId).permissions,['read']);
});

test('configured default expiration applies and key-id permission checks respect expiry',()=>{
  const manager=new ApiKeyManager({defaultKeyExpiryDays:1});
  const {key,keyId,expiresAt}=manager.createKey();
  assert.ok(Date.parse(expiresAt)>Date.now());
  manager.keys.get(keyId).expiresAt=new Date(Date.now()-1).toISOString();
  assert.deepEqual(manager.validateKey(key),{valid:false,reason:'expired'});
  assert.equal(manager.hasPermission(keyId,'read'),false);
});

test('failed rotation retains the existing credential and metadata',()=>{
  const manager=new ApiKeyManager();
  const {key,keyId}=manager.createKey();
  const before=manager.getKey(keyId);
  manager.generateKey=()=>{throw Error('fixture entropy unavailable');};
  assert.throws(()=>manager.rotateKey(keyId),/fixture entropy unavailable/);
  assert.deepEqual(manager.getKey(keyId),before);
  assert.equal(manager.validateKey(key)?.valid,true);
});

test('ordinary role assignments retain exact permissions, and admin covers defined roles',()=>{
  const manager=new ApiKeyManager();
  const {keyId}=manager.createKey({permissions:['write']});
  assert.equal(manager.hasPermission(keyId,'write'),true);
  assert.equal(manager.hasPermission(keyId,'read'),false);
  const {keyId:admin}=manager.createKey({permissions:['admin']});
  for(const permission of ['read','write','delegate','admin']) assert.equal(manager.hasPermission(admin,permission),true);
  assert.equal(manager.hasPermission(admin,'unknown'),false);
});

test('signature input types and canonical metadata are validated without throwing',()=>{
  const manager=new ApiKeyManager({signatureSecret:'fixture-secret'});
  const timestamp=Date.now().toString();
  const value={fixture:true};
  const signature=manager.generateSignature(value,timestamp);
  assert.equal(manager.verifySignature(value,signature,timestamp),true);
  assert.equal(manager.verifySignature(value,{digest:signature},timestamp),false);
  const cyclic={};cyclic.self=cyclic;
  assert.equal(manager.verifySignature(cyclic,signature,timestamp),false);
});

test('invalid configured IP range is rejected as a range, valid loopback subnet is retained',()=>{
  const manager=new ApiKeyManager({allowedIPs:[{type:'cidr',value:'127.0.0.0/'}]});
  assert.equal(manager._cidrToRange('127.0.0.0/'),null);
  assert.equal(manager._cidrToRange('127.0.0.0/24/additional'),null);
  assert.equal(manager._ipToBuffer('127..0.1'),null);
  assert.equal(new ApiKeyManager({allowedIPs:[{type:'cidr',value:'127.0.0.0/24'}]}).checkIPWhitelist('127.0.0.1'),true);
});
