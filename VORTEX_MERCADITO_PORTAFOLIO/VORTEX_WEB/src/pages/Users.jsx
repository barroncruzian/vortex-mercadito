import React,{useEffect,useState} from 'react';
import {api} from '../api.js';

const ROLES={ADMIN:'Administrador',STANDARD_USER:'Usuario estándar',INVITADO:'Invitado'};
const EMPTY={username:'',password:'',role:'STANDARD_USER'};
export default function Users({user}){
  const isAdmin=user.role==='ADMIN';
  const [list,setList]=useState([]);const [f,setF]=useState(EMPTY);const [msg,setMsg]=useState({t:'',ok:true});const [pw,setPw]=useState({});
  const load=()=>api('/users').then(setList).catch(e=>setMsg({t:e.message,ok:false}));
  useEffect(()=>{if(!isAdmin)return;let mounted=true;const refresh=()=>api('/users').then(data=>{if(mounted)setList(data)}).catch(e=>{if(mounted)setMsg({t:e.message,ok:false})});refresh();const timer=setInterval(refresh,10000);return()=>{mounted=false;clearInterval(timer)}},[isAdmin]);
  const say=(t,ok=true)=>setMsg({t,ok});
  const create=async e=>{e.preventDefault();try{await api('/users',{method:'POST',body:f});setF(EMPTY);say('Usuario creado');load()}catch(err){say(err.message,false)}};
  const update=async(u,changes,okText)=>{try{await api(`/users/${u.id}`,{method:'PUT',body:changes});say(okText);load()}catch(err){say(err.message,false);load()}};
  const resetPw=async u=>{const p=pw[u.id]||'';if(p.length<8)return say('La nueva contraseña debe tener al menos 8 caracteres',false);await update(u,{password:p},`Contraseña de ${u.username} actualizada`);setPw(a=>({...a,[u.id]:''}))};
  const active=list.filter(u=>u.active);const online=list.filter(u=>u.online);const count=r=>active.filter(u=>u.role===r).length;
  return <div className="module-root"><header className="module-header"><h1 className="page-title">Administración de usuarios</h1><p className="page-description">Cuentas, roles y permisos del sistema.</p></header>
    <div className="stat-row"><div className="stat-card"><div className="card-title">Conectados ahora</div><div className="card-value">{online.length}</div></div><div className="stat-card"><div className="card-title">Administradores</div><div className="card-value">{count('ADMIN')}</div></div><div className="stat-card"><div className="card-title">Usuarios estándar</div><div className="card-value">{count('STANDARD_USER')}</div></div><div className="stat-card"><div className="card-title">Invitados</div><div className="card-value">{count('INVITADO')}</div></div></div>
    <div className="two-col"><section className="content-card"><div className="company-label" style={{marginBottom:12}}>USUARIOS</div>
      {list.map(u=><div className="invite-row" key={u.id} style={{display:'flex',flexWrap:'wrap',alignItems:'center',gap:8,padding:'10px 0',borderBottom:'1px solid #252D39',opacity:u.active?1:.55}}>
        <span style={{flex:'1 1 120px'}}>{u.username}{u.id===user.id&&' (tú)'}{!u.active&&' · cuenta desactivada'}</span>
        <span title={u.online?'Conectado recientemente':'Sin actividad reciente'} style={{display:'inline-flex',alignItems:'center',gap:6,whiteSpace:'nowrap',borderRadius:20,padding:'5px 9px',fontSize:11,fontWeight:700,background:u.online?'rgba(34,197,94,.12)':'rgba(148,163,184,.12)',color:u.online?'#4ADE80':'#A7B0BF',border:`1px solid ${u.online?'rgba(34,197,94,.28)':'rgba(148,163,184,.22)'}`}}><span style={{fontSize:9}}>{u.online?'●':'○'}</span>{u.online?'Activo':'Desconectado'}</span>
        {isAdmin?<>
          <select value={u.role} onChange={e=>update(u,{role:e.target.value},`Rol de ${u.username} cambiado a ${ROLES[e.target.value]}`)}>{Object.entries(ROLES).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
          <button type="button" className={u.active?'danger-button':'secondary-button'} style={{padding:'8px 12px'}} onClick={()=>update(u,{active:!u.active},u.active?`${u.username} desactivado`:`${u.username} activado`)}>{u.active?'Desactivar':'Activar'}</button>
          <input className="input-field" type="password" autoComplete="new-password" placeholder="Nueva contraseña" style={{maxWidth:170,padding:'8px 10px'}} value={pw[u.id]||''} onChange={e=>setPw(a=>({...a,[u.id]:e.target.value}))}/>
          <button type="button" className="secondary-button" style={{padding:'8px 12px'}} onClick={()=>resetPw(u)}>Cambiar</button>
        </>:<span className="status-label">{ROLES[u.role]}</span>}
      </div>)}
    </section>
    {isAdmin?<section className="content-card"><div className="company-label" style={{marginBottom:12}}>CREAR USUARIO</div><form onSubmit={create} style={{display:'flex',flexDirection:'column',gap:12}}><input className="input-field" placeholder="Usuario" value={f.username} onChange={e=>setF({...f,username:e.target.value})}/><input className="input-field" type="password" placeholder="Contraseña (mín. 8)" autoComplete="new-password" value={f.password} onChange={e=>setF({...f,password:e.target.value})}/><select value={f.role} onChange={e=>setF({...f,role:e.target.value})}>{Object.entries(ROLES).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select><button className="primary-button">Crear usuario</button></form></section>:<section className="content-card"><div className="notice">Solo un administrador puede administrar usuarios.</div></section>}</div>
    {msg.t&&<div className="notice" style={msg.ok?{}:{borderColor:'#59333D',color:'#FF8995'}}>{msg.t}</div>}</div>;
}
