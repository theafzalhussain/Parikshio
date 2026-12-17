'use client';

import { useState } from 'react';
import { Check, Sparkles } from 'lucide-react';
import type { Question } from '@shared/types';
import { api } from '@/lib/api';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { useToast } from '../ui/Toast';

interface Draft { id:string; answer:string; reason:string; source:string }
interface Row { q:Question; draft?:Draft; answer:string; selected:boolean }

export function KeyReview({questions, reload, ai}:{
  questions: Question[]; reload:()=> Promise<unknown>; ai:boolean
}) {
  const {push} = useToast();
  const [rows,setRows] = useState<Row[]>([]);
  const [working,setWorking] = useState(false);
  const [saving,setSaving] = useState(false);
  const [offset,setOffset] = useState(0);
  const [message,setMessage] = useState('');
  const missing = questions.filter(q => q.type === 'fill' ? !q.acceptedAnswers.length :
    (q.type === 'mcq' || q.type === 'truefalse') && q.correctOptionIndex == null);
  if (!missing.length && !rows.length) return null;
  const start = offset < missing.length ? offset : 0;
  const batch = missing.slice(start,start+12);
  const chosen = rows.filter(r=>r.selected && r.answer.trim());
  function update(id:string, changes:Partial<Row>) {
    setRows(prev=>prev.map(r=>r.q.id===id ? {...r,...changes} : r));
  }
  async function review() {
    setWorking(true);
    setMessage('');
    let drafts:Draft[] = [];
    try {
      const result = await api<{drafts:Draft[];warning?:string}>('/questions/recover-keys',{
        method:'POST',body:{ids:batch.map(q=>q.id)}
      });
      drafts = result.drafts;
      setMessage(result.warning || '');
    } catch(e) { setMessage((e as Error).message + ' You can enter the correct answers below.'); }
    setRows(batch.map(q=>{
      const draft = drafts.find(d=>d.id===q.id);
      return {q,draft,answer:draft?.answer ?? '',selected:false};
    }));
    setWorking(false);
  }
  async function apply() {
    setSaving(true);
    const saved = new Set<string>();
    let failure = '';
    for (const {q,answer} of chosen) {
      try {
        await api('/questions/'+q.id,{method:'PATCH',body:{
          onlyIfUnkeyed:true,expectedPrompt:q.prompt,expectedOptions:q.options,expectedType:q.type,
          ...(q.type==='fill' ? {acceptedAnswers:answer.split('\n').map(a=>a.trim()).filter(Boolean)} :
          {correctOptionIndex:answer.charCodeAt(0)-65})
        }});
        saved.add(q.id);
      } catch (e) { failure = (e as Error).message; }
    }
    await reload();
    setSaving(false);
    if (saved.size) push({kind:'success',title:'Saved '+saved.size+' answer keys',body:'Existing responses were checked again. Teacher scores are preserved.'});
    setRows(failure ? rows.filter(r=>!saved.has(r.q.id)) : []);
    setMessage(failure);
    setOffset(0);
  }
  return <>
    <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gold-300/25 bg-gold-300/5 p-4">
      <div className="min-w-0 flex-1 basis-60">
        <h3 className="text-sm font-semibold text-gold-200">Answer review · {missing.length} unkeyed</h3>
        <p className="mt-1 text-xs leading-5 text-white/65">Check saved paper text{ai ? ' and send unresolved questions to Gemini for suggestions' : ''}. Blanks can be marked manually. Only approved answers are saved.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {missing.length>12 && <Button variant="ghost" size="sm" disabled={working} onClick={()=>setOffset(start+12>=missing.length?0:start+12)}>Next batch</Button>}
        <Button variant="secondary" size="sm" loading={working} onClick={review}><Sparkles className="h-4 w-4"/>Review keys{missing.length>12?' · '+(start+1)+'–'+(start+batch.length):''}</Button>
      </div>
    </section>
    <Modal open={!!rows.length} onClose={()=>{if (!saving) setRows([])}} title="Review answer keys"
      description="Check every suggestion before approving it. Saving regrades existing responses. Manual scores are preserved."
      footer={<Button variant="gold" disabled={!chosen.length} loading={saving} onClick={apply}><Check className="h-4 w-4"/>Save approved ({chosen.length})</Button>}>
      {message && <p role="status" className="mb-4 text-sm text-amber-300">{message}</p>}
      {rows.map(({q,answer,draft,selected},i)=><fieldset key={q.id} disabled={saving} className="mb-4 min-w-0 rounded-xl border border-white/10 p-4">
        <p className="break-words text-sm font-semibold">{q.sourceIndex ?? i+1}. {q.prompt}</p>
        <p className="my-2 text-xs text-white/60">{q.points} pts · {draft?.source ?? 'Enter manually'} {draft?.reason}</p>
        {q.type==='fill' ? <textarea aria-label="Accepted answers" placeholder="One accepted answer per line" className="w-full rounded-lg border border-white/15 bg-black/30 p-2 text-sm"
          value={answer} onChange={e=>update(q.id,{answer:e.target.value,selected:false})}/> :
          q.options.map((opt,j)=>{const letter=String.fromCharCode(65+j);return <label key={j} className="flex items-start gap-2 py-1 text-sm">
            <input className="mt-1" type="radio" name={q.id} checked={letter===answer} onChange={()=>update(q.id,{answer:letter,selected:false})}/>{letter}. {opt}
          </label>})}
        <label className="mt-3 flex items-center gap-2 text-xs font-semibold text-gold-200"><input type="checkbox" disabled={!answer.trim()} checked={selected}
          onChange={e=>update(q.id,{selected:e.target.checked})}/>Approve answer</label>
      </fieldset>)}
    </Modal>
  </>;
}
