import React,{useEffect,useRef,useState} from 'react';
import {api} from '../api.js';

const ACCEPT='image/jpeg,image/png,image/gif,image/webp,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.json,.rtf,.odt,.ods,.odp';
const EXT={pdf:'application/pdf',txt:'text/plain',csv:'text/csv',json:'application/json',rtf:'application/rtf',doc:'application/msword',xls:'application/vnd.ms-excel',ppt:'application/vnd.ms-powerpoint',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt:'application/vnd.oasis.opendocument.text',ods:'application/vnd.oasis.opendocument.spreadsheet',odp:'application/vnd.oasis.opendocument.presentation',
  jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',gif:'image/gif',webp:'image/webp',mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',m4a:'audio/mp4',aac:'audio/aac',flac:'audio/flac',webm:'audio/webm'};
const mimeOf=f=>f.type||EXT[(f.name.split('.').pop()||'').toLowerCase()]||'application/octet-stream';
const fmtSize=n=>n>=1048576?(n/1048576).toFixed(1)+' MB':Math.max(1,Math.round(n/1024))+' KB';

function Attachment({m,group}){
  const url=`${group?'/api/group-files/':'/api/files/'}${m.file_id}`;
  if(m.file_mime.startsWith('image/'))return <a href={url} target="_blank" rel="noreferrer"><img className="bubble-img" src={url} alt={m.file_name} loading="lazy"/></a>;
  if(m.file_mime.startsWith('audio/'))return <audio className="bubble-audio" controls preload="metadata" src={url}/>;
  return <a className="bubble-file" href={`${url}?download=1`}>📄 {m.file_name} <span>({fmtSize(m.file_size)})</span></a>;
}

export default function Messages({user,onRead}){
  const [convs,setConvs]=useState([]);const [groups,setGroups]=useState([]);const [sel,setSel]=useState(null);const [msgs,setMsgs]=useState([]);const [text,setText]=useState('');const [err,setErr]=useState('');const [busy,setBusy]=useState(false);const [rec,setRec]=useState(false);const [maxMb,setMaxMb]=useState(null);
  const [showNew,setShowNew]=useState(false);const [newName,setNewName]=useState('');const [newMembers,setNewMembers]=useState([]);
  const [info,setInfo]=useState(null);const [showInfo,setShowInfo]=useState(false);const [renameTo,setRenameTo]=useState('');const [addId,setAddId]=useState('');
  const endRef=useRef(null);const selRef=useRef(null);selRef.current=sel;const fileRef=useRef(null);const recorder=useRef(null);
  useEffect(()=>{api('/config').then(c=>setMaxMb(c.maxUploadMb)).catch(()=>{})},[]);
  const loadConvs=()=>api('/messages/conversations').then(setConvs).catch(e=>setErr(e.message));
  const loadGroups=()=>api('/groups').then(setGroups).catch(e=>setErr(e.message));
  const loadAll=()=>{loadConvs();loadGroups()};
  useEffect(()=>{loadAll();const t=setInterval(loadAll,5000);return()=>clearInterval(t)},[]);
  const loadInfo=()=>{const s=selRef.current;if(!s?.group)return Promise.resolve();return api(`/groups/${s.id}`).then(g=>{if(selRef.current?.key===s.key){setInfo(g);setRenameTo(g.name)}}).catch(e=>setErr(e.message))};
  useEffect(()=>{setMsgs([]);setInfo(null);setShowInfo(false);if(!sel)return;let alive=true;let running=false;const key=sel.key;
    const path=sel.group?`/groups/${sel.id}/messages`:`/messages/with/${sel.id}`;
    const poll=async()=>{
      if(running)return;running=true;
      try{
        const fresh=await api(path);
        if(!alive||selRef.current?.key!==key)return;
        setMsgs(fresh);onRead?.();
      }catch(e){if(alive)setErr(e.message)}
      finally{running=false}
    };
    poll();if(sel.group)loadInfo();
    const t=setInterval(poll,1500);
    const onVisible=()=>{if(document.visibilityState==='visible')poll()};
    document.addEventListener('visibilitychange',onVisible);
    return()=>{alive=false;clearInterval(t);document.removeEventListener('visibilitychange',onVisible)};
  },[sel?.key]);
  useEffect(()=>{endRef.current?.scrollIntoView({block:'end'})},[msgs.length]);
  useEffect(()=>()=>{try{recorder.current?.stream?.getTracks().forEach(t=>t.stop())}catch{}},[]);

  const pickUser=c=>setSel({key:`u${c.id}`,id:c.id,name:c.username,group:false});
  const pickGroup=g=>setSel({key:`g${g.id}`,id:g.id,name:g.name,group:true});

  const send=async e=>{e.preventDefault();const s=selRef.current;if(!text.trim()||!s)return;try{const m=s.group?await api(`/groups/${s.id}/messages`,{method:'POST',body:{body:text}}):await api('/messages',{method:'POST',body:{to:s.id,body:text}});setMsgs(a=>a.some(x=>x.id===m.id)?a:[...a,m]);setText('');setErr('');loadAll()}catch(e){setErr(e.message)}};

  const upload=async(file,caption='')=>{
    const s=selRef.current;if(!s)return;
    if(maxMb&&file.size>maxMb*1024*1024){setErr(`El archivo supera el máximo del servidor (${maxMb} MB)`);return}
    setBusy(true);setErr('');
    try{
      const url=s.group?`/api/groups/${s.id}/upload?name=${encodeURIComponent(file.name)}&caption=${encodeURIComponent(caption)}`:`/api/messages/upload?to=${s.id}&name=${encodeURIComponent(file.name)}&caption=${encodeURIComponent(caption)}`;
      const r=await fetch(url,{method:'POST',headers:{'Content-Type':mimeOf(file)},body:file,credentials:'same-origin'});
      const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||`Error ${r.status}`);
      setMsgs(a=>a.some(x=>x.id===d.id)?a:[...a,d]);loadAll();
    }catch(e){setErr(e.message)}finally{setBusy(false)}
  };
  const onPick=e=>{const f=e.target.files?.[0];e.target.value='';if(f)upload(f,text.trim()).then(()=>setText(''))};

  const toggleRec=async()=>{
    if(rec){recorder.current?.stop();return}
    if(!window.isSecureContext){
      setErr('El navegador bloquea el micrófono porque esta dirección no es segura. Abre VORTEX mediante https://IP-DE-TU-PC:5173 e instala el certificado raíz en este dispositivo.');
      return;
    }
    if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder){
      setErr('Este navegador no admite grabación de audio. Prueba con una versión reciente de Chrome o Edge.');
      return;
    }
    let stream;
    try{
      stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
      const candidates=['audio/webm;codecs=opus','audio/ogg;codecs=opus','audio/mp4'];
      const mimeType=candidates.find(t=>MediaRecorder.isTypeSupported?.(t));
      const mr=mimeType?new MediaRecorder(stream,{mimeType}):new MediaRecorder(stream);
      const chunks=[];
      mr.ondataavailable=e=>{if(e.data?.size)chunks.push(e.data)};
      mr.onerror=()=>{stream.getTracks().forEach(t=>t.stop());setRec(false);setErr('Ocurrió un error mientras se grababa el audio. Inténtalo de nuevo.');};
      mr.onstop=()=>{
        stream.getTracks().forEach(t=>t.stop());
        recorder.current=null;setRec(false);
        if(!chunks.length){setErr('La grabación quedó vacía. Comprueba el micrófono e inténtalo otra vez.');return;}
        const type=(mr.mimeType||chunks[0]?.type||'audio/webm').split(';')[0].toLowerCase();
        const ext=type.includes('ogg')?'ogg':type.includes('mp4')?'m4a':type.includes('mpeg')?'mp3':'webm';
        upload(new File([new Blob(chunks,{type})],`audio-${Date.now()}.${ext}`,{type}));
      };
      mr.start(250);recorder.current=mr;setRec(true);setErr('');
    }catch(error){
      stream?.getTracks().forEach(t=>t.stop());
      const message=error?.name==='NotAllowedError'?'Permiso de micrófono denegado. Permite el acceso al micrófono en el navegador y vuelve a intentarlo.':error?.name==='NotFoundError'?'No se encontró un micrófono conectado.':error?.name==='NotReadableError'?'El micrófono está siendo utilizado por otra aplicación.':'No se pudo iniciar el micrófono. Revisa sus permisos y que el dispositivo tenga uno disponible.';
      setErr(message);
    }
  };

  const deleteMessage=async id=>{
    if(!window.confirm('¿Borrar este mensaje y su archivo adjunto?'))return;
    try{await api(sel?.group?`/group-messages/${id}`:`/messages/${id}`,{method:'DELETE'});setMsgs(a=>a.filter(m=>m.id!==id));loadAll();setErr('')}
    catch(e){setErr(e.message)}
  };
  const deleteConversation=async()=>{
    if(!sel||sel.group||!window.confirm(`¿Borrar toda la conversación con ${sel.name}? Se eliminarán mensajes, imágenes y audios para ambos usuarios.`))return;
    try{await api(`/messages/with/${sel.id}`,{method:'DELETE'});setMsgs([]);setSel(null);loadAll();setErr('')}
    catch(e){setErr(e.message)}
  };

  // ----- grupos -----
  const toggleNewMember=id=>setNewMembers(a=>a.includes(id)?a.filter(x=>x!==id):[...a,id]);
  const createGroup=async e=>{e.preventDefault();
    try{const g=await api('/groups',{method:'POST',body:{name:newName,members:newMembers}});setShowNew(false);setNewName('');setNewMembers([]);setErr('');await loadGroups();pickGroup(g)}
    catch(e){setErr(e.message)}};
  const saveGroup=async changes=>{try{const g=await api(`/groups/${sel.id}`,{method:'PUT',body:changes});setInfo(g);setRenameTo(g.name);setSel(s=>s&&s.key===`g${g.id}`?{...s,name:g.name}:s);setAddId('');setErr('');loadGroups()}catch(e){setErr(e.message)}};
  const leaveGroup=async()=>{if(!sel?.group||!window.confirm(`¿Salir del grupo "${sel.name}"?`))return;
    try{await api(`/groups/${sel.id}/leave`,{method:'POST'});setSel(null);loadAll();setErr('')}catch(e){setErr(e.message)}};
  const deleteGroup=async()=>{if(!sel?.group||!window.confirm(`¿Eliminar el grupo "${sel.name}" con todos sus mensajes y archivos para todos los integrantes?`))return;
    try{await api(`/groups/${sel.id}`,{method:'DELETE'});setSel(null);loadAll();setErr('')}catch(e){setErr(e.message)}};
  const candidates=info?convs.filter(c=>!info.members.some(m=>m.id===c.id)):[];

  return <div className="module-root"><header className="module-header"><h1 className="page-title">Mensajes</h1><p className="page-description">Conversa con otros usuarios o en grupos. Puedes enviar fotos, audios y documentos {maxMb?`(máx. ${maxMb>=1024?(maxMb/1024)+' GB':maxMb+' MB'} por archivo)`:''}.</p></header>
    <div className="chat-layout"><section className="content-card chat-list"><div className="company-label" style={{marginBottom:12}}>USUARIOS</div>
      {convs.length===0&&<div className="empty-state">No hay otros usuarios todavía. Un administrador puede crearlos en Usuarios.</div>}
      {convs.map(c=><button key={c.id} className={`chat-conv ${sel?.key===`u${c.id}`?'active':''}`} onClick={()=>pickUser(c)}><span className="chat-conv-name">{c.username}{c.unread>0&&<span className="badge">{c.unread}</span>}</span><span className="chat-conv-last">{c.last_at?(c.last_body||'📎 Archivo adjunto'):'Sin mensajes'}</span></button>)}
      <div className="company-label" style={{margin:'18px 0 12px'}}>GRUPOS</div>
      <button type="button" className="secondary-button" style={{width:'100%',marginBottom:10}} onClick={()=>setShowNew(v=>!v)}>{showNew?'Cancelar':'+ Nuevo grupo'}</button>
      {showNew&&<form onSubmit={createGroup} style={{display:'flex',flexDirection:'column',gap:8,marginBottom:12}}>
        <input className="input-field" placeholder="Nombre del grupo" maxLength={60} value={newName} onChange={e=>setNewName(e.target.value)}/>
        <div className="status-label">Integrantes:</div>
        {convs.map(c=><label key={c.id} style={{display:'flex',gap:8,alignItems:'center',fontSize:13,color:'#D8DEE9'}}><input type="checkbox" checked={newMembers.includes(c.id)} onChange={()=>toggleNewMember(c.id)}/>{c.username}</label>)}
        <button className="primary-button" type="submit">Crear grupo</button></form>}
      {groups.length===0&&!showNew&&<div className="empty-state">Aún no estás en ningún grupo.</div>}
      {groups.map(g=><button key={g.id} className={`chat-conv ${sel?.key===`g${g.id}`?'active':''}`} onClick={()=>pickGroup(g)}><span className="chat-conv-name">👥 {g.name}{g.unread>0&&<span className="badge">{g.unread}</span>}</span><span className="chat-conv-last">{g.last_at?(g.last_body||'📎 Archivo adjunto'):`${g.member_count} integrantes`}</span></button>)}
    </section>
    <section className="content-card chat-panel">{!sel?<div className="empty-state">Elige un usuario o un grupo para empezar a chatear.</div>:<>
      <div className="toolbar" style={{margin:0,justifyContent:"space-between"}}><div className="company-label">{sel.group?`GRUPO ${sel.name.toUpperCase()}${info?` · ${info.members.length}`:''}`:`CHAT CON ${sel.name.toUpperCase()}`}</div>
        <div className="toolbar" style={{gap:8}}>{sel.group?<><button type="button" className="secondary-button" onClick={()=>setShowInfo(v=>!v)}>{showInfo?'Ocultar integrantes':'Integrantes'}</button><button type="button" className="secondary-button" onClick={leaveGroup}>Salir</button></>:<button type="button" className="secondary-button" onClick={deleteConversation}>Borrar chat</button>}</div></div>
      {sel.group&&showInfo&&info&&<div className="notice" style={{display:'flex',flexDirection:'column',gap:10}}>
        <div>{info.members.map(m=><span key={m.id} className="pill" style={{marginRight:6,marginBottom:6}}>{m.username}{m.id===info.created_by?' (creador)':''}{info.can_manage&&m.id!==info.created_by&&<button type="button" className="chip-x" title="Quitar del grupo" onClick={()=>saveGroup({remove:[m.id]})}>✕</button>}</span>)}</div>
        {info.can_manage&&<>
          <div className="toolbar" style={{gap:8}}><select value={addId} onChange={e=>setAddId(e.target.value)}><option value="">Agregar integrante…</option>{candidates.map(c=><option key={c.id} value={c.id}>{c.username}</option>)}</select><button type="button" className="secondary-button" disabled={!addId} onClick={()=>saveGroup({add:[Number(addId)]})}>Agregar</button></div>
          <div className="toolbar" style={{gap:8}}><input className="input-field" style={{maxWidth:260}} maxLength={60} value={renameTo} onChange={e=>setRenameTo(e.target.value)}/><button type="button" className="secondary-button" disabled={!renameTo.trim()||renameTo.trim()===info.name} onClick={()=>saveGroup({name:renameTo})}>Renombrar</button><button type="button" className="danger-button" onClick={deleteGroup}>Eliminar grupo</button></div></>}
      </div>}
      <div className="chat-messages">{msgs.map(m=><div key={m.id} className={`bubble ${m.sender_id===user.id?'mine':'theirs'}`}>{sel.group&&m.sender_id!==user.id&&<div className="status-label" style={{marginBottom:2}}>{m.sender_name}</div>}{m.file_id&&<Attachment m={m} group={sel.group}/>}{m.body&&<div>{m.body}</div>}<span className="bubble-time">{m.created_at.slice(11,16)}</span>{(m.sender_id===user.id||user.role==='ADMIN')&&<button type="button" className="chip-x" title="Borrar mensaje/archivo" onClick={()=>deleteMessage(m.id)}>✕</button>}</div>)}<div ref={endRef}/></div>
      <form className="chat-form" onSubmit={send}>
        <input ref={fileRef} type="file" accept={ACCEPT} hidden onChange={onPick}/>
        <button type="button" className="secondary-button icon-btn" title="Adjuntar foto o documento" disabled={busy||rec} onClick={()=>fileRef.current?.click()}>📎</button>
        <button type="button" className={`secondary-button icon-btn ${rec?'recording':''}`} title={rec?'Detener y enviar audio':'Grabar audio'} disabled={busy} onClick={toggleRec}>{rec?'⏹':'🎤'}</button>
        <input className="input-field" placeholder={rec?'Grabando… pulsa ⏹ para enviar':busy?'Enviando…':'Escribe un mensaje…'} maxLength={4000} value={text} disabled={rec} onChange={e=>setText(e.target.value)}/>
        <button className="primary-button" type="submit" disabled={busy||rec}>Enviar</button></form></>}
      {err&&<div className="login-status" style={{color:'#FF8995'}}>{err}</div>}
    </section></div></div>;
}
