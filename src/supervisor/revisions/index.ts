import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decidePromotion, type Evaluation, type Policy } from './policy.ts';

export type Tool = { name:string; description:string; parameters:Record<string,unknown>; entryPoint:'run'; outputKind:'json'|'text'|'image'; families:string[]; sourceDigest:string; testsDigest:string; dependencies:string[]; active:boolean };
export type Hook = { id:string; event:'session_start'|'before_done'; family:string; toolDigest:string; inputScope:'task_metadata'|'artifact_snapshot'; arguments:Record<string,unknown> };
export type Note = { id:string; family:string; text:string; sourceRunId:string; applicability:string; expiresAt:string };
export type Manifest = { tools:Tool[]; hooks:Hook[]; notes:Note[] };
export type Bundle = { version:1; manifest:Manifest; artifacts:Record<string,string> };
export type Operation = { op:'put'; kind:'tool'|'hook'|'note'; value:Tool|Hook|Note } | { op:'remove'; kind:'tool'|'hook'|'note'; id:string };
export type Proposal = { baseDigest:string; family:string; evidenceRunIds:string[]; expectedBenefit:string; operations:Operation[]; artifacts:Record<string,string> };
export const emptyManifest = ():Manifest => ({ tools:[], hooks:[], notes:[] });
const hash = (s:string) => createHash('sha256').update(s,'utf8').digest('hex');
const obj = (x:unknown):x is Record<string,any> => !!x && typeof x === 'object' && !Array.isArray(x) && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
export function canonical(value:unknown):string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (obj(value)) return '{' + Object.keys(value).sort().map(k => JSON.stringify(k)+':'+canonical(value[k])).join(',') + '}';
  throw new Error('non_json_value');
}
export const digest = (value:unknown) => hash(canonical(value));
export const artifactDigest = (value:string) => hash(value);
const fail = (reason:string):never => { throw new Error(reason); };
const keys = (v:unknown, required:string[]) => { if (!obj(v) || Object.keys(v).sort().join('|') !== [...required].sort().join('|')) fail('invalid_fields'); };
const text = (v:unknown, max=256) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const ident = (v:unknown) => typeof v === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(v);
const sha = (v:unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const unique = (xs:string[]) => new Set(xs).size === xs.length;
const strings = (v:unknown, max:number) => Array.isArray(v) && v.length <= max && v.every(x=>text(x)) && unique(v);
function checkBundle(b:Bundle):void {
  keys(b,['version','manifest','artifacts']); if (b.version !== 1) fail('invalid_version');
  keys(b.manifest,['tools','hooks','notes']);
  const {tools,hooks,notes}=b.manifest;
  if (!Array.isArray(tools)||tools.length>64||!Array.isArray(hooks)||hooks.length>64||!Array.isArray(notes)||notes.length>128||!obj(b.artifacts)) fail('bundle_bounds');
  if (Buffer.byteLength(canonical(b)) > 2_000_000) fail('bundle_too_large');
  for (const [k,v] of Object.entries(b.artifacts)) if (!sha(k)||typeof v !== 'string'||Buffer.byteLength(v)>256_000||artifactDigest(v)!==k) fail('artifact_digest_mismatch');
  const toolDigests = new Map<string,Tool>();
  for (const t of tools) {
    keys(t,['name','description','parameters','entryPoint','outputKind','families','sourceDigest','testsDigest','dependencies','active']);
    if (!ident(t.name)||t.name.startsWith('rp_')||!text(t.description,2000)||!obj(t.parameters)||t.parameters.type !== 'object'||Buffer.byteLength(canonical(t.parameters))>16000||t.entryPoint!=='run'||!['json','text','image'].includes(t.outputKind)||!strings(t.families,16)||!t.families.length||!strings(t.dependencies,32)||!t.dependencies.every(sha)||typeof t.active!=='boolean'||!sha(t.sourceDigest)||!sha(t.testsDigest)||!text(b.artifacts[t.sourceDigest],256000)||!text(b.artifacts[t.testsDigest],256000)) fail('invalid_tool');
    toolDigests.set(digest(t),t);
  }
  if (!unique(tools.map(t=>t.name))) fail('duplicate_tool');
  for (const family of new Set(tools.flatMap(t=>t.families))) if (tools.filter(t=>t.active && t.families.includes(family)).length>8) fail('active_tool_limit');
  const visits = new Map<string,number>();
  const visit = (d:string) => { if (visits.get(d)===1) fail('dependency_cycle'); if (visits.get(d)===2) return; const t=toolDigests.get(d); if (!t) fail('missing_dependency'); visits.set(d,1); for (const dep of t!.dependencies) visit(dep); visits.set(d,2); };
  for (const d of toolDigests.keys()) visit(d);
  for (const h of hooks) {
    keys(h,['id','event','family','toolDigest','inputScope','arguments']);
    if (!ident(h.id)||!text(h.family)||!['session_start','before_done'].includes(h.event)||!sha(h.toolDigest)||!toolDigests.has(h.toolDigest)||!toolDigests.get(h.toolDigest)!.active||!toolDigests.get(h.toolDigest)!.families.includes(h.family)||!obj(h.arguments)||Buffer.byteLength(canonical(h.arguments))>8000||(h.event==='session_start' ? h.inputScope!=='task_metadata' : h.inputScope!=='artifact_snapshot')) fail('invalid_hook');
  }
  if (!unique(hooks.map(h=>h.id))||!unique(hooks.map(h=>h.event+'\0'+h.family))) fail('duplicate_hook');
  for (const n of notes) { keys(n,['id','family','text','sourceRunId','applicability','expiresAt']); if (!ident(n.id)||!text(n.family)||!text(n.text,2400)||!text(n.sourceRunId)||!text(n.applicability,500)||!text(n.expiresAt)||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(n.expiresAt)||!Number.isFinite(Date.parse(n.expiresAt))) fail('invalid_note'); }
  if (!unique(notes.map(n=>n.id))) fail('duplicate_note');
}
export function applyProposal(base:Bundle,p:Proposal):Bundle {
  checkBundle(base); keys(p,['baseDigest','family','evidenceRunIds','expectedBenefit','operations','artifacts']);
  if (!sha(p.baseDigest)||p.baseDigest!==digest(base)) fail('parent_mismatch');
  if (!text(p.family)||!strings(p.evidenceRunIds,32)||!p.evidenceRunIds.length||!text(p.expectedBenefit,2000)||!Array.isArray(p.operations)||!p.operations.length||p.operations.length>64||!obj(p.artifacts)) fail('invalid_proposal');
  const b:Bundle=JSON.parse(canonical(base));
  for (const [k,v] of Object.entries(p.artifacts)) { if (!sha(k)||typeof v!=='string'||artifactDigest(v)!==k) fail('artifact_digest_mismatch'); b.artifacts[k]=v; }
  for (const op of p.operations) {
    if (!obj(op)||!['tool','hook','note'].includes(op.kind)) fail('invalid_operation');
    const list:any[] = op.kind==='tool'?b.manifest.tools:op.kind==='hook'?b.manifest.hooks:b.manifest.notes;
    const inScope=(v:any) => op.kind==='tool' ? Array.isArray(v?.families) && v.families.includes(p.family) : v?.family===p.family;
    if (op.op==='remove') { keys(op,['op','kind','id']); if (!ident(op.id)) fail('invalid_operation'); const i=list.findIndex(x=>(op.kind==='tool'?x.name:x.id)===op.id); if (i<0) fail('missing_removal'); if (!inScope(list[i])) fail('out_of_scope'); list.splice(i,1); }
    else if (op.op==='put') { keys(op,['op','kind','value']); if (!obj(op.value)) fail('invalid_operation'); const id=op.kind==='tool'?(op.value as any).name:(op.value as any).id; if (!ident(id)) fail('invalid_operation'); if (!inScope(op.value)) fail('out_of_scope'); const i=list.findIndex(x=>(op.kind==='tool'?x.name:x.id)===id); if (i<0) list.push(op.value); else { if (!inScope(list[i])) fail('out_of_scope'); list[i]=op.value; } if (op.kind==='note' && !p.evidenceRunIds.includes((op.value as Note).sourceRunId)) fail('note_evidence_missing'); }
    else fail('invalid_operation');
  }
  checkBundle(b); return b;
}
export function applicableNotes(b:Bundle,family:string,now:string):Note[] { checkBundle(b); if (!Number.isFinite(Date.parse(now))) fail('invalid_time'); let chars=0; return b.manifest.notes.filter(n=>n.family===family && Date.parse(n.expiresAt)>Date.parse(now)).filter(n=>{ const size=Buffer.byteLength(n.text+n.applicability,'utf8'); if (chars+size>600) return false; chars+=size; return true; }).slice(0,3); }

export class RevisionRegistry {
  private db:DatabaseSync; private dir:string;
  constructor(dir:string) { this.dir=dir; mkdirSync(join(dir,'bundles'),{recursive:true}); this.db=new DatabaseSync(join(dir,'registry.sqlite')); this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS active (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL); CREATE TABLE IF NOT EXISTS receipts (id INTEGER PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS versions (digest TEXT PRIMARY KEY, admitted INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS quarantine (digest TEXT PRIMARY KEY, reason TEXT NOT NULL);`); }
  close() { this.db.close(); }
  stage(b:Bundle):string { checkBundle(b); const d=digest(b), path=join(this.dir,'bundles',d+'.json'); const data=canonical(b); if (existsSync(path)) { if (readFileSync(path,'utf8')!==data) fail('corrupt_bundle'); } else { const temp=path+'.'+randomUUID()+'.tmp'; writeFileSync(temp,data,{encoding:'utf8',flag:'wx'}); const fd=openSync(temp,'r+'); try { fsyncSync(fd); } finally { closeSync(fd); } renameSync(temp,path); } this.load(d); return d; }
  load(d:string):Bundle { if (!sha(d)) fail('invalid_digest'); let b:Bundle; try { b=JSON.parse(readFileSync(join(this.dir,'bundles',d+'.json'),'utf8')); } catch { return fail('missing_or_corrupt_bundle'); } checkBundle(b); if (digest(b)!==d) fail('corrupt_bundle'); return b; }
  initialize(manifest:Manifest=emptyManifest()):string { const d=this.stage({version:1,manifest,artifacts:{}}); this.db.exec('BEGIN IMMEDIATE'); try { if (this.db.prepare('SELECT digest FROM active WHERE id=1').get()) fail('already_initialized'); this.db.prepare('INSERT INTO versions VALUES (?,1)').run(d); this.db.prepare('INSERT INTO active VALUES (1,?)').run(d); this.db.exec('COMMIT'); return d; } catch(e) { this.db.exec('ROLLBACK'); throw e; } }
  active():{digest:string;bundle:Bundle} { const row=this.db.prepare('SELECT digest FROM active WHERE id=1').get() as {digest:string}|undefined; if (!row) return fail('uninitialized'); if (this.db.prepare('SELECT 1 FROM quarantine WHERE digest=?').get(row.digest)) fail('active_quarantined'); return {digest:row.digest,bundle:this.load(row.digest)}; }
  private record(data:Record<string,unknown>) { this.db.prepare('INSERT INTO receipts(data) VALUES (?)').run(canonical(data)); }
  receipts():Record<string,unknown>[] { return (this.db.prepare('SELECT data FROM receipts ORDER BY id').all() as {data:string}[]).map(r=>JSON.parse(r.data)); }
  commit(p:Proposal,policy:Policy,evaluation:Evaluation):Record<string,unknown> {
    const incumbent=this.active(); let candidate:string|null=null, reason:string[]=[]; let accepted=false; const decision=decidePromotion(policy,evaluation);
    try { candidate=this.stage(applyProposal(this.load(p.baseDigest),p)); } catch(e) { reason=['proposal_invalid',e instanceof Error?e.message:'unknown_error']; }
    this.db.exec('BEGIN IMMEDIATE'); try {
      const current=(this.db.prepare('SELECT digest FROM active WHERE id=1').get() as {digest:string}).digest;
      if (current!==p.baseDigest) reason=['stale_parent'];
      else if (candidate && this.db.prepare('SELECT 1 FROM quarantine WHERE digest=?').get(candidate)) reason=['candidate_quarantined'];
      else if (candidate && !reason.length) { reason=decision.reasons; if (decision.accepted) { this.db.prepare('INSERT INTO versions VALUES (?,1) ON CONFLICT(digest) DO UPDATE SET admitted=1').run(candidate); this.db.prepare('UPDATE active SET digest=? WHERE id=1 AND digest=?').run(candidate,current); accepted=true; } }
      const receipt={type:'promotion',policy,parent:p.baseDigest,candidate,incumbent:current,family:p.family,evidenceRunIds:p.evidenceRunIds,expectedBenefit:p.expectedBenefit,accepted,reasons:reason,evaluation,activeAfter:accepted?candidate:current,at:new Date().toISOString()}; this.record(receipt); this.db.exec('COMMIT'); return receipt;
    } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
  rollback(expectedActive:string,restoreDigest:string,reason:string):Record<string,unknown> {
    if (!sha(expectedActive)||!sha(restoreDigest)||!text(reason,2000)||expectedActive===restoreDigest) fail('invalid_rollback'); this.load(restoreDigest);
    this.db.exec('BEGIN IMMEDIATE'); try { const current=(this.db.prepare('SELECT digest FROM active WHERE id=1').get() as {digest:string}).digest; if (current!==expectedActive) fail('stale_parent'); if (!this.db.prepare('SELECT 1 FROM versions WHERE digest=? AND admitted=1').get(restoreDigest)||this.db.prepare('SELECT 1 FROM quarantine WHERE digest=?').get(restoreDigest)) fail('invalid_restore'); this.db.prepare('INSERT INTO quarantine VALUES (?,?) ON CONFLICT(digest) DO UPDATE SET reason=excluded.reason').run(current,reason); this.db.prepare('UPDATE active SET digest=? WHERE id=1').run(restoreDigest); const receipt={type:'rollback',candidate:current,restoreDigest,reason,activeAfter:restoreDigest,at:new Date().toISOString()}; this.record(receipt); this.db.exec('COMMIT'); return receipt; } catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
}

