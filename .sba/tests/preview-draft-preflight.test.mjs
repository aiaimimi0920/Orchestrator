import test from 'node:test';
import assert from 'node:assert/strict';
import {candidateReport,inspectPair} from './preview-draft-preflight.mjs';

const side=name=>({origin:`https://${name}.invalid`,callback:`https://${name}.invalid/auth/callback`,
  client:`fixture-${name}`,secretAlias:`fixture-ref-${name}`});
const source=side('source'),preview=side('preview');

test('current candidate regenerates target but inherits runtime identity and secret reference',()=>{
  assert.deepEqual(candidateReport().issues,['preview:callback-mismatch','shared-browser-host',
    'shared-runtime-callback','shared-runtime-client','shared-secret-reference']);
});
test('hypothetical isolated pair passes the static comparison only',()=>{
  assert.deepEqual(inspectPair(source,preview),[]);
});
for(const [name,overrides,expected] of [
  ['different port shares cookie host',{origin:source.origin+':8443',callback:source.origin+':8443/auth/callback'},['shared-browser-host']],
  ['exact runtime callback reused',{origin:source.origin,callback:source.callback},['shared-browser-host','shared-runtime-callback']],
  ['wrong callback path',{callback:preview.callback+'/'},['preview:callback-mismatch']],
  ['inherited client',{client:source.client},['shared-runtime-client']],
  ['inherited reference',{secretAlias:source.secretAlias},['shared-secret-reference']],
  ['missing reference',{secretAlias:undefined},['preview:unknown-secret-reference']],
  ['malformed origin',{origin:preview.origin+'/'},['preview:invalid-runtime','preview:callback-mismatch']],
  ['unknown client',{client:''},['preview:invalid-runtime','preview:callback-mismatch']],
]) test(name,()=>assert.deepEqual(inspectPair(source,{...preview,...overrides}),expected));
