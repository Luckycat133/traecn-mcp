'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {formatBatchProgress}=require('./batch-observation');

test('actual progress formatter retains original 30-unit bar for confirmed numeric progress',()=>{
  for(const [current,total,filled,percent] of [[0,10,0,0],[5,10,15,50],[10,10,30,100]]){
    assert.deepEqual(formatBatchProgress(current,total),{
      bar:'█'.repeat(filled)+'░'.repeat(30-filled),percent,current,total,complete:current===total
    });
  }
  const partial=formatBatchProgress(999,1000);
  assert.equal(partial.percent,99);assert.equal(partial.complete,false);
});
test('invalid progress is unavailable rather than NaN, RangeError or a false 100%',()=>{
  for(const [current,total] of [[0,0],[1,0],[-1,5],[7,5],[NaN,10],[1,Infinity],[1.5,5],['1',2],[1,Number.MAX_SAFE_INTEGER+1]]){
    assert.equal(formatBatchProgress(current,total),null);
  }
});
