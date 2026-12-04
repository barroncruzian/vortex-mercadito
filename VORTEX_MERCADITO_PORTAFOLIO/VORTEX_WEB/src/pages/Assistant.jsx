import React,{useEffect,useRef,useState} from 'react';
import {api} from '../api.js';

const ACCEPT='.pdf,.docx,.xlsx,.pptx,.odt,.ods,.odp,.txt,.md,.csv,.tsv,.json,.log,.xml,.html,.css,.js,.jsx,.ts,.py,.java,.sql,.yml,.yaml,.ini,.sh,.c,.cpp,.cs,.php,.rb,.go,.rs';
const SR=typeof window!=='undefined'&&(window.SpeechRecognition||window.webkitSpeechRecognition);

export default function Assistant(){
  const [models,setModels]=useState(null);const [model,setModel]=useState('');const [msgs,setMsgs]=useState([]);const [text,setText]=useState('');const [doc,setDoc]=useState(null);const [uploading,setUploading]=useState(false);const [busy,setBusy]=useState(false);const [listening,setListening]=useState(false);const [err,setErr]=useState('');
  const endRef=useRef(null);const abort=useRef(null);const fileRef=useRef(null);const recog=useRef(null);
  const loadModels=()=>api('/ai/models').then(d=>{setModels(d);setModel(m=>m||d.models[0]||'')}).catch(e=>setErr(e.message));
  useEffect(()=>{
    loadModels();
    api('/ai/history').then(rows=>setMsgs(rows.map(m=>({role:m.role,content:m.content,file:m.file_name||undefined}))))
      .catch(e=>setErr(e.message));
    return()=>{abort.current?.abort();recog.current?.abort?.()}
  },[]);
  useEffect(()=>{endRef.current?.scrollIntoView({block:'end'})},[msgs]);

  const pickDoc=async e=>{const f=e.target.files?.[0];e.target.value='';if(!f)return;
    setUploading(true);setErr('');
    try{
      const r=await fetch(`/api/ai/files?name=${encodeURIComponent(f.name)}`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:f,credentials:'same-origin'});
      const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||`Error ${r.status}`);
      setDoc(d);
    }catch(e){setErr(e.message)}finally{setUploading(false)}};

  const removeDoc=async()=>{
    if(!doc)return;
    try{await api(`/ai/files/${doc.id}`,{method:'DELETE'});setDoc(null);setErr('')}
    catch(e){setErr(e.message)}
  };

  const dictate=()=>{
    if(!SR){setErr('Tu navegador no tiene dictado por voz. Usa Chrome o Edge.');return}
    if(listening){recog.current?.stop();return}
    const r=new SR();r.lang=navigator.language?.startsWith('es')?navigator.language:'es-MX';r.interimResults=false;r.continuous=true;
    r.onresult=ev=>{let t='';for(let i=ev.resultIndex;i<ev.results.length;i++)if(ev.results[i].isFinal)t+=ev.results[i][0].transcript;if(t)setText(a=>(a?a+' ':'')+t.trim())};
    r.onerror=ev=>{setErr(ev.error==='not-allowed'?'Permiso de micrófono denegado.':`Error de dictado: ${ev.error}`);setListening(false)};
    r.onend=()=>setListening(false);
    try{r.start();recog.current=r;setListening(true);setErr('')}catch{setErr('No se pudo iniciar el dictado.')}};

  const send=async e=>{e.preventDefault();if((!text.trim()&&!doc)||busy||uploading||!model)return;
    recog.current?.stop?.();
    const q=text.trim()||'Resume este documento.';
    const history=[...msgs,{role:'user',content:q,file:doc?.name,fileIds:doc?[doc.id]:undefined}];
    setMsgs([...history,{role:'assistant',content:''}]);setText('');setDoc(null);setBusy(true);setErr('');
    const ac=new AbortController();abort.current=ac;
    try{
      const r=await fetch('/api/ai/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model,messages:history.map(({role,content,fileIds})=>({role,content,fileIds}))}),signal:ac.signal});
      if(!r.ok){const d=await r.json().catch(()=>({}));throw new Error(d.error||`Error ${r.status}`)}
      const reader=r.body.getReader(),dec=new TextDecoder();let buf='';
      for(;;){const {done,value}=await reader.read();if(done)break;buf+=dec.decode(value,{stream:true});const lines=buf.split('\n');buf=lines.pop();
        for(const l of lines){if(!l.trim())continue;try{const j=JSON.parse(l);const piece=j.message?.content||'';if(piece)setMsgs(a=>{const c=[...a];c[c.length-1]={...c[c.length-1],content:c[c.length-1].content+piece};return c})}catch{}}}
    }catch(e){if(e.name!=='AbortError'){setErr(e.message);setMsgs(a=>a.length&&a[a.length-1].content===''?a.slice(0,-1):a)}}
    finally{setBusy(false)}};

  return <div className="module-root"><header className="module-header"><h1 className="page-title">Asistente IA</h1><p className="page-description">Chat con un modelo local de Ollama. Puedes adjuntar documentos (PDF, Word, Excel, PowerPoint, texto…). No acepta fotos ni videos.</p></header>
    <section className="content-card chat-panel" style={{minHeight:480}}>
      <div className="toolbar" style={{margin:0}}><span className="status-label">{models===null?'Conectando…':models.online?'Ollama conectado':'Ollama no disponible'}</span>
        <select value={model} onChange={e=>setModel(e.target.value)} disabled={!models?.models.length}>{models?.models.length?models.models.map(m=><option key={m}>{m}</option>):<option>Sin modelos</option>}</select>
        <button className="secondary-button" onClick={loadModels}>↻ Actualizar</button><button className="secondary-button" onClick={async()=>{abort.current?.abort();try{await api('/ai/history',{method:'DELETE'});setMsgs([]);setDoc(null);setErr('')}catch(e){setErr(e.message)}}}>Nueva conversación</button></div>
      {models&&!models.online&&<div className="notice">No se encontró Ollama. Instálalo, ejecuta <code>ollama serve</code> y descarga un modelo, por ejemplo <code>ollama pull llama3.2</code>.</div>}
      {models?.online&&!models.models.length&&<div className="notice">Ollama funciona pero no tiene modelos. Ejecuta <code>ollama pull llama3.2</code> y pulsa Actualizar.</div>}
      <div className="chat-messages">{msgs.length===0&&<div className="empty-state">Pregunta lo que quieras sobre tu inventario, productos o proveedores.</div>}
        {msgs.map((m,i)=><div key={i} className={`bubble ${m.role==='user'?'mine':'theirs'}`} style={{whiteSpace:'pre-wrap'}}>{m.file&&<div className="bubble-file">📄 {m.file}</div>}{m.content||(busy&&i===msgs.length-1?'…':'')}</div>)}<div ref={endRef}/></div>
      {uploading&&<div className="doc-chip">Subiendo y leyendo el documento…</div>}{doc&&<div className="doc-chip">📄 {doc.name} · {doc.chars.toLocaleString()} caracteres{doc.truncated&&' (la IA leerá solo el inicio)'}<button type="button" className="chip-x" onClick={removeDoc}>✕</button></div>}
      <form className="chat-form" onSubmit={send}>
        <input ref={fileRef} type="file" hidden accept={ACCEPT} onChange={pickDoc}/>
        <button type="button" className="secondary-button icon-btn" title="Adjuntar documento (PDF, Word, Excel, PowerPoint, texto…)" disabled={busy||uploading} onClick={()=>fileRef.current?.click()}>📎</button>
        <button type="button" className={`secondary-button icon-btn ${listening?'recording':''}`} title={listening?'Detener dictado':'Dictar por voz'} disabled={busy} onClick={dictate}>{listening?'⏹':'🎤'}</button>
        <input className="input-field" placeholder={listening?'Escuchando…':'Escribe tu pregunta…'} value={text} onChange={e=>setText(e.target.value)} disabled={busy||!model}/>
        <button className="primary-button" disabled={busy||uploading||!model}>{busy?'…':'Enviar'}</button></form>
      {err&&<div className="login-status" style={{color:'#FF8995'}}>{err}</div>}
    </section></div>;
}
