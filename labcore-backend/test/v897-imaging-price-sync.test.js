// v8.9.7 imaging catalogue <-> Price Management single server record,
// updated v8.9.8: only admin/receptionist write the price; a
// radiographer/sonographer exam save is needsPricing until they do.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const express = require('express'); const { once } = require('node:events');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labcore-v897-'));
process.env.DB_PATH = path.join(tempDir, 'v897.sqlite'); delete process.env.DATABASE_URL;
const db = require('../db');
const authPath = require.resolve('../middleware/auth');
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth(req,_res,next){ const role=req.get('x-test-role')||'admin'; req.user={id:'test-'+role,name:'Test '+role,role}; next(); },
  requireRole(...roles){ return (req,res,next)=>roles.includes(req.user.role)?next():res.status(403).json({error:'Forbidden'}); },
  requireStepUp(req,_res,next){ next(); } } };
const app = express(); app.use(express.json());
app.use('/api', require('../routes/misc'));
app.use('/api/patients', require('../routes/patients'));
app.use('/api/imaging', require('../routes/imaging'));
let server, baseUrl;
async function request(method, route, { role='admin', body }={}) {
  const r = await fetch(baseUrl+route,{method,headers:{'content-type':'application/json','x-test-role':role},body:body==null?undefined:JSON.stringify(body)});
  const text=await r.text(); let parsed=null; try{parsed=JSON.parse(text);}catch(e){}
  return {status:r.status, body:parsed, text};
}
test('v8.9.7 imaging price sync', async (t) => {
  await db.ready; server=app.listen(0,'127.0.0.1'); await once(server,'listening');
  baseUrl='http://127.0.0.1:'+server.address().port; t.after(()=>server.close());

  await t.test('radiographer adds X-ray, price NOT written; receptionist prices it', async () => {
    const r = await request('POST','/api/imaging/procedures',{role:'radiographer',
      body:{name:'X-Ray Demo Wrist',modality:'XR',code:'XR-WRIST',bodyPart:'Wrist',price:120}});
    assert.equal(r.status,201,r.text);
    assert.equal(r.body.price,null); assert.equal(r.body.needsPricing,true);
    assert.equal(r.body.priceIgnored,true);
    let prices = await request('GET','/api/prices',{role:'receptionist'});
    assert.equal(prices.body.imaging['X-Ray Demo Wrist'],undefined);
    const put = await request('PUT','/api/prices/imaging/'+encodeURIComponent('X-Ray Demo Wrist'),
      {role:'receptionist',body:{name:'X-Ray Demo Wrist',code:'XR-WRIST',category:'XR',price:120}});
    assert.equal(put.status,200,put.text);
    prices = await request('GET','/api/prices',{role:'receptionist'});
    assert.equal(prices.body.imaging['X-Ray Demo Wrist'].price,120);
    const procs = await request('GET','/api/imaging/procedures?modality=XR',{role:'admin'});
    const p = procs.body.find(x=>x.name==='X-Ray Demo Wrist');
    assert.equal(p.price,120); assert.equal(p.needsPricing,false);
  });

  await t.test('sonographer adds scan, price NOT written; receptionist syncs it; cross-dept blocked', async () => {
    const r = await request('POST','/api/imaging/procedures',{role:'sonographer',
      body:{name:'Demo Renal Ultrasound',modality:'US',code:'US-RENAL',price:250}});
    assert.equal(r.status,201,r.text);
    assert.equal(r.body.needsPricing,true); assert.equal(r.body.price,null);
    let prices = await request('GET','/api/prices',{role:'admin'});
    assert.equal(prices.body.imaging['Demo Renal Ultrasound'],undefined);
    const priced = await request('POST','/api/imaging/procedures',{role:'receptionist',
      body:{name:'Demo Renal Ultrasound',modality:'US',code:'US-RENAL',price:250}});
    assert.equal(priced.status,200,priced.text); assert.equal(priced.body.price,250);
    assert.equal(priced.body.needsPricing,false);
    prices = await request('GET','/api/prices',{role:'admin'});
    assert.equal(prices.body.imaging['Demo Renal Ultrasound'].price,250);
    assert.equal((await request('POST','/api/imaging/procedures',{role:'sonographer',
      body:{name:'Sneak X-Ray',modality:'XR',price:1}})).status,403);
  });

  await t.test('edit price in Price Management -> catalogue reflects; new price creates catalogue entry', async () => {
    const put = await request('PUT','/api/prices/imaging/'+encodeURIComponent('X-Ray Demo Wrist'),
      {role:'admin',body:{name:'X-Ray Demo Wrist',code:'XR-WRIST',category:'XR',price:150}});
    assert.equal(put.status,200,put.text);
    let procs = await request('GET','/api/imaging/procedures?modality=XR',{role:'admin'});
    assert.equal(procs.body.find(x=>x.name==='X-Ray Demo Wrist').price,150);
    const put2 = await request('PUT','/api/prices/imaging/'+encodeURIComponent('CT Demo Sinus'),
      {role:'admin',body:{name:'CT Demo Sinus',code:'CT-SINUS',category:'CT',price:600}});
    assert.equal(put2.status,200,put2.text);
    procs = await request('GET','/api/imaging/procedures?modality=CT',{role:'admin'});
    const ct = procs.body.find(x=>x.name==='CT Demo Sinus');
    assert.ok(ct,'catalogue entry created from Price Management'); assert.equal(ct.price,600);
  });

  await t.test('re-adding existing: radiographer price ignored, receptionist updates, no duplicate', async () => {
    const ignored = await request('POST','/api/imaging/procedures',{role:'radiographer',
      body:{name:'X-Ray Demo Wrist',modality:'XR',price:175}});
    assert.equal(ignored.status,200,ignored.text);
    assert.equal(ignored.body.price,150,'existing price kept');
    assert.equal(ignored.body.priceIgnored,true);
    const r = await request('POST','/api/imaging/procedures',{role:'receptionist',
      body:{name:'X-Ray Demo Wrist',modality:'XR',price:175}});
    assert.equal(r.status,200,r.text); assert.equal(r.body.price,175);
    const prices = await request('GET','/api/prices',{role:'admin'});
    assert.equal(prices.body.imaging['X-Ray Demo Wrist'].price,175);
    const count = await db.prepare("SELECT COUNT(*) c FROM imaging_exams WHERE name='X-Ray Demo Wrist'").get();
    assert.equal(Number(count.c),1);
  });

  await t.test('billing uses synced price', async () => {
    const patient={id:'PAT-V897',fullName:'Demo Patient (fictional)',mobile:'+233200000897',
      encounters:[{visitId:'VIS-V897',service:'Radiography',status:'Waiting',
        orders:[{id:'ORD-V897',type:'Imaging',item:'X-Ray Demo Wrist',status:'Pending'}],
        billing:[{item:'X-Ray Demo Wrist',amount:1}]}]};
    const saved=await request('POST','/api/patients',{role:'receptionist',body:patient});
    assert.equal(saved.status,200,saved.text);
    const stored=JSON.parse((await db.prepare('SELECT data_json FROM patients WHERE id=?').get('PAT-V897')).data_json);
    const line=stored.encounters[0].billing.find(l=>l.item==='X-Ray Demo Wrist');
    assert.ok(line); assert.equal(line.amount,175,'server synced price billed');
  });

  await t.test('invalid price rejected, nothing saved', async () => {
    const r=await request('POST','/api/imaging/procedures',{role:'radiographer',
      body:{name:'Bad Price X-Ray',modality:'XR',price:-5}});
    assert.equal(r.status,400);
    const prices=await request('GET','/api/prices',{role:'admin'});
    assert.equal(prices.body.imaging['Bad Price X-Ray'],undefined);
  });
});
