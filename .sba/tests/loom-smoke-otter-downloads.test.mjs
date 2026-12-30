import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyTransfer} from './loom-smoke-otter-network.mjs';

const stage='a'.repeat(32);
const full={stage,status:200,size:100};
const part=(start,last)=>({stage,status:206,request:`bytes=${start}-${last}`,
  range:`bytes ${start}-${last}/100`,size:last+1-start});
const first=part(0,49),second=part(50,99);

test('one download may split, overlap and retry nonzero ranges within the same stage',()=>{
  verifyTransfer([full],100);
  verifyTransfer([second,first,second],100);
  verifyTransfer([full,{...second,request:'bytes=50-'}],100);
  verifyTransfer([],0);
});

test('never count two starts, multiple jobs, a missing stage or a cache refetch as one download',()=>{
  assert.throws(()=>verifyTransfer([first,first,second],100),/initial GET/);
  assert.throws(()=>verifyTransfer([first,{...second,stage:'b'.repeat(32)}],100),/single Loom download stage/);
  assert.throws(()=>verifyTransfer([{...full,stage:null}],100),/single Loom download stage/);
  assert.throws(()=>verifyTransfer([],100),/single Loom download stage/);
  assert.throws(()=>verifyTransfer([second],0),/refetch/);
});

test('publisher responses must match the Range request, total and coverage',()=>{
  assert.throws(()=>verifyTransfer([first],100),/incomplete/);
  assert.throws(()=>verifyTransfer([first,part(51,99)],100),/missing publisher range/);
  for(const other of [part(50,100),{...second,size:51},{...second,status:200},
    {...second,range:'bytes 50-99/101'},{...second,request:'bytes=51-'},{...second,status:416}]) {
    assert.throws(()=>verifyTransfer([first,other],100),/invalid/);
  }
});
