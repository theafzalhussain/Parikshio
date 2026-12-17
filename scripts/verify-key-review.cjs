// Offline regression test. No provider calls or external database.
const assert = require('node:assert/strict');
Object.assign(process.env,{NODE_ENV:'development',MONGODB_URI:'',GEMINI_API_KEY:'local-test',GEMINI_MODEL:'gemini-test'});
let calls=0;
global.fetch=async(url,options)=>{
  if(!options?.body) return Response.json({models:[]});
  const task=JSON.parse(options.body);
  const verify=task.systemInstruction.parts[0].text.startsWith('Work out');
  const rows=JSON.parse(task.contents[0].parts[0].text);
  calls++;
  assert(rows.length<=12);
  const keys=rows.map(r=>({ref:r.ref,answer:verify && r.question!=='Q2'?'B':'A',certain:r.question!=='Q3',reason:'test'}));
  return Response.json({candidates:[{content:{parts:[{text:JSON.stringify({keys})}]}}]});
};
const {store}=require('../server/store');
const {resumeKeyQueue,undoable,writeKey}=require('../server/keyQueue');
const rows=Array.from({length:69},(_,i)=>({id:String(i),prompt:'Q'+i,type:'mcq',options:['One','Two'],createdBy:'test',acceptedAnswers:[],correctOptionIndex:null,keyConflict:i===4,keyReview:{mode:i===5?'suggest':'smart',status:'queued'}}));
store.questions.push(...rows);
(async()=>{
 const task=resumeKeyQueue();
 rows[0].correctOptionIndex=1;
 rows[0].keyReview=undefined;
 await task;
 assert.equal(calls,12);
 assert.equal(rows[0].correctOptionIndex,1);
 assert(!undoable(rows[0]));
 assert.equal(rows.filter(undoable).length,64);
 for(const i of [2,3,4]) assert.equal(rows[i].keyReview.status,'check');
 assert.equal(rows[5].keyReview.status,'verified');
 assert.equal(rows[5].correctOptionIndex,null);
 writeKey(rows[1],'',{...rows[1].keyReview,status:'verified'});
 assert.equal(rows[1].correctOptionIndex,null);
 assert(!undoable(rows[1]));
 console.log('69 questions passed across six batches, including conflicts, edits, suggestions and undo.');
})().catch(err=>{console.error(err);process.exitCode=1});
