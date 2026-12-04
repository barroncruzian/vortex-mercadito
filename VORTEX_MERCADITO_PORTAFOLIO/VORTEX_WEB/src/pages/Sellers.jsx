import React,{useEffect,useState} from 'react';
import {api} from '../api.js';

const blank={title:'',description:'',category:'',price:'',stock:'1',image:''};
const money=n=>new Intl.NumberFormat('es-MX',{style:'currency',currency:'MXN'}).format(Number(n)||0);

export default function Sellers({user,onProductsChanged}){
  const [products,setProducts]=useState([]);
  const [sales,setSales]=useState([]);
  const [form,setForm]=useState(blank);
  const [selected,setSelected]=useState(null);
  const [tab,setTab]=useState('products');
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  const [imageBusy,setImageBusy]=useState(false);
  const [imageInputKey,setImageInputKey]=useState(0);
  const [access,setAccess]=useState({status:'SIN_SOLICITUD',isAdmin:false});
  const [requests,setRequests]=useState([]);
  const [payout,setPayout]=useState({configured:false});
  const [editPayout,setEditPayout]=useState(false);
  const [payoutForm,setPayoutForm]=useState({holder:'',clabe:''});
  const refresh=async()=>{
    try{
      const [p,s,a,po]=await Promise.all([api('/marketplace/products'),api('/marketplace/sales'),api('/marketplace/access'),api('/marketplace/payout')]);
      setProducts(p);setSales(s);setAccess(a);setPayout(po);
      if(a.isAdmin)setRequests(await api('/marketplace/access/requests'));
    }
    catch(e){setMessage(e.message)}
  };
  useEffect(()=>{refresh()},[]);
  const change=(k,v)=>setForm(f=>({...f,[k]:v}));
  const chooseImage=e=>{
    const file=e.target.files?.[0];
    if(!file)return;
    if(file.size>450*1024){setMessage('La foto debe pesar máximo 450 KB.');e.target.value='';return;}
    if(!['image/png','image/jpeg','image/webp','image/gif'].includes(file.type)){setMessage('Usa una imagen PNG, JPG, WEBP o GIF.');e.target.value='';return;}
    const reader=new FileReader();
    setImageBusy(true);
    reader.onload=()=>{if(typeof reader.result==='string'){change('image',reader.result);setMessage('Foto lista para publicar.');}setImageBusy(false);};
    reader.onerror=()=>{setMessage('No se pudo leer la foto. Intenta con otro archivo.');setImageBusy(false);};
    reader.readAsDataURL(file);
  };
  const clear=()=>{setForm(blank);setSelected(null);setMessage('');setImageInputKey(v=>v+1)};
  const save=async e=>{
    e.preventDefault();setBusy(true);setMessage('');
    try{
      const wasEditing=!!selected;
      const body={...form,price:Number(form.price),stock:Number(form.stock)};
      const saved=await api(wasEditing?`/marketplace/products/${selected.id}`:'/marketplace/products',
        {method:wasEditing?'PUT':'POST',body});
      setProducts(a=>wasEditing?a.map(p=>p.id===saved.id?saved:p):[saved,...a]);
      await onProductsChanged?.();
      clear();
      setMessage(saved.shopSync?.status==='SINCRONIZADO'
        ? (wasEditing?'Cambios guardados y reflejados en Mercadito.':'Producto publicado y ya aparece en Mercadito.')
        : 'Producto guardado en VORTEX, pero falta sincronizarlo con Mercadito. Usa Reintentar y revisa la conexión.');
    }catch(err){setMessage(err.message)}finally{setBusy(false)}
  };
  const edit=p=>{
    if(p.sellerId!==user.id&&!(user.role==='ADMIN'||user.baseAdmin))return;
    setSelected(p);setForm({title:p.title,description:p.description||'',category:p.category,price:String(p.price),stock:String(p.stock),image:''});setImageInputKey(v=>v+1);setTab('products');
  };
  const deactivate=async p=>{
    if(!window.confirm('¿Desactivar esta publicación también en Mercadito?'))return;
    try{
      const result=await api(`/marketplace/products/${p.id}/deactivate`,{method:'POST'});
      setProducts(a=>a.map(x=>x.id===p.id?{...x,active:false,shopSync:result.shopSync}:x));
      await onProductsChanged?.();
      setMessage(result.shopSync?.status==='SINCRONIZADO'?'Publicación desactivada en VORTEX y Mercadito.':'Se desactivó en VORTEX, pero Mercadito aún debe recibir el cambio.');
    }catch(e){setMessage(e.message)}
  };
  const activate=async p=>{
    try{
      const result=await api(`/marketplace/products/${p.id}/activate`,{method:'POST'});
      setProducts(a=>a.map(x=>x.id===p.id?{...x,active:true,shopSync:result.shopSync}:x));
      await onProductsChanged?.();
      setMessage(result.shopSync?.status==='SINCRONIZADO'?'Publicación reactivada en VORTEX y Mercadito.':'Se reactivó en VORTEX, pero Mercadito aún debe recibir el cambio.');
    }catch(e){setMessage(e.message)}
  };
  const retrySync=async p=>{
    try{
      const result=await api(`/marketplace/products/${p.id}/sync`,{method:'POST'});
      setProducts(a=>a.map(x=>x.id===p.id?{...x,shopSync:result.shopSync}:x));
      setMessage(result.ok?'Producto sincronizado con Mercadito.':`No se pudo sincronizar: ${result.shopSync?.error||'revisa la conexión'}`);
    }catch(e){setMessage(e.message)}
  };
  const syncAll=async()=>{
    setBusy(true);
    try{
      const result=await api('/marketplace/sync-all',{method:'POST'});
      await refresh();
      setMessage(`Sincronización terminada: ${result.synced} producto(s) enviados, ${result.pending} pendiente(s).`);
    }catch(e){setMessage(e.message)}finally{setBusy(false)}
  };
  const mine=products.filter(p=>p.sellerId===user.id);
  const openShop=async()=>{
    try{const d=await api('/marketplace/shop-ticket',{method:'POST',body:{}});
      const f=document.createElement('form');f.method='POST';f.action=d.shopUrl;f.target='_blank';
      const i=document.createElement('input');i.type='hidden';i.name='ticket';i.value=d.ticket;f.appendChild(i);document.body.appendChild(f);f.submit();f.remove();
    }catch(e){setMessage(e.message)}
  };
  const requestSeller=async()=>{
    try{const a=await api('/marketplace/access/request',{method:'POST'});setAccess(x=>({...x,status:a.status}));setMessage('Solicitud enviada al administrador de esta base.')}
    catch(e){setMessage(e.message)}
  };
  const decideSeller=async(userId,status)=>{
    try{await api(`/marketplace/access/${userId}`,{method:'POST',body:{status}});setRequests(a=>a.filter(x=>x.userId!==userId));setMessage(`Solicitud ${status.toLowerCase()}.`)}
    catch(e){setMessage(e.message)}
  };
  const savePayout=async e=>{
    e.preventDefault();
    try{const r=await api('/marketplace/payout',{method:'PUT',body:payoutForm});setPayout(r);setPayoutForm({holder:'',clabe:''});setEditPayout(false);setMessage('Cuenta para recibir pagos guardada (cifrada).')}
    catch(err){setMessage(err.message)}
  };
  const removePayout=async()=>{
    if(!window.confirm('¿Eliminar tu cuenta para recibir pagos? No podrás publicar hasta registrar otra.'))return;
    try{const r=await api('/marketplace/payout',{method:'DELETE'});setPayout(r);setMessage('Cuenta eliminada.')}
    catch(err){setMessage(err.message)}
  };
  const canSell=access.isAdmin||access.status==='APROBADO';
  const canPublish=canSell;

  return <div className="module-root">
    <header className="module-header"><h1 className="page-title">Vendedores</h1>
      <p className="page-description">Publica y administra tus productos aquí. Las publicaciones se reflejan automáticamente en la tienda Mercadito.</p></header>
    <section className="content-card" style={{marginBottom:16}}>
      <div className="company-label">AUTORIZACIÓN DE VENDEDOR</div>
      {access.isAdmin?<p className="news-description">Como administrador puedes autorizar a miembros de esta base de trabajo.</p>:
        <div className="news-description">Estado de tu cuenta: <strong>{access.status}</strong>.
          {access.status==='APROBADO'?' Ya puedes publicar productos.':access.status==='PENDIENTE'?' Tu solicitud está esperando aprobación.':' Solicita autorización para publicar productos.'}
          {access.status!=='APROBADO'&&<div style={{marginTop:12}}><button className="primary-button" onClick={requestSeller} disabled={access.status==='PENDIENTE'}>Solicitar acceso de vendedor</button></div>}
        </div>}
      {canSell&&<div style={{marginTop:12}}><button className="primary-button" onClick={openShop}>Abrir Mercadito (vista de comprador) ↗</button></div>}
      {access.isAdmin&&requests.map(r=><div className="actions-row" key={r.userId} style={{marginTop:10}}>
        <strong>{r.username}</strong><span>Solicitud pendiente</span>
        <button className="primary-button" onClick={()=>decideSeller(r.userId,'APROBADO')}>Aprobar</button>
        <button className="danger-button" onClick={()=>decideSeller(r.userId,'RECHAZADO')}>Rechazar</button>
      </div>)}
      {message&&<div className="notice" role="status" style={{marginTop:10}}>{message}</div>}
    </section>
    <div className="stat-row">
      <div className="stat-card"><div className="card-title">Mis publicaciones</div><div className="card-value">{mine.length}</div></div>
      <div className="stat-card"><div className="card-title">Publicaciones activas del equipo</div><div className="card-value">{products.filter(p=>p.active).length}</div></div>
      <div className="stat-card"><div className="card-title">Mis ventas registradas</div><div className="card-value">{sales.filter(s=>s.sellerId===user.id).length}</div></div>
    </div>
    <div className="toolbar">
      <button className={tab==='products'?'primary-button':'secondary-button'} onClick={()=>setTab('products')}>Productos de vendedores</button>
      <button className={tab==='sales'?'primary-button':'secondary-button'} onClick={()=>setTab('sales')}>Mis ventas</button>
      <button className="secondary-button" onClick={refresh}>Actualizar</button>
      {canSell&&<button className="secondary-button" onClick={syncAll} disabled={busy}>Sincronizar catálogo con Mercadito</button>}
    </div>
    {tab==='products'?<>
      {canPublish&&<section className="content-card">
        <div className="company-label">{selected?'EDITAR PUBLICACIÓN':'NUEVA PUBLICACIÓN'}</div>
        <form onSubmit={save} className="two-col" style={{marginTop:14}}>
          <label className="form-field">Nombre del producto<input className="input-field" maxLength="160" required value={form.title} onChange={e=>change('title',e.target.value)}/></label>
          <label className="form-field">Categoría<input className="input-field" maxLength="80" required value={form.category} onChange={e=>change('category',e.target.value)}/></label>
          <label className="form-field">Precio (MXN)<input className="input-field" type="number" min="0" step="0.01" required value={form.price} onChange={e=>change('price',e.target.value)}/></label>
          <label className="form-field">Existencias<input className="input-field" type="number" min="0" max="100000" step="1" required value={form.stock} onChange={e=>change('stock',e.target.value)}/></label>
          <label className="form-field" style={{gridColumn:'1/-1'}}>Descripción<textarea className="input-field" rows="3" maxLength="4000" value={form.description} onChange={e=>change('description',e.target.value)}/></label>
          <label className="form-field" style={{gridColumn:'1/-1'}}>Foto del producto (máximo 450 KB)<input key={imageInputKey} className="input-field" type="file" accept="image/png,image/jpeg,image/webp,image/gif" onChange={chooseImage}/><small>{form.image?'Nueva foto seleccionada.':selected?.hasImage?'Este producto ya tiene foto; selecciona otra para reemplazarla.':'La foto aparecerá en la tarjeta de Mercadito.'}</small>{form.image&&<img src={form.image} alt="Vista previa del producto" style={{display:'block',maxHeight:150,maxWidth:220,objectFit:'contain',marginTop:8,borderRadius:10}}/>}</label>
          <div className="actions-row" style={{gridColumn:'1/-1'}}><button className="primary-button" disabled={busy||imageBusy}>{imageBusy?'Leyendo foto…':busy?'Guardando…':selected?'Guardar cambios':'Publicar producto'}</button><button type="button" className="secondary-button" onClick={clear}>Limpiar</button></div>
        </form>
        {message&&<div className="notice" role="status">{message}</div>}
      </section>}
      <section className="content-card" style={{marginTop:16}}>
        <div className="company-label" style={{marginBottom:14}}>CATÁLOGO DEL ESPACIO DE TRABAJO</div>
        <div className="table-wrap"><table className="product-list"><thead><tr><th>Producto</th><th>Vendedor</th><th>Categoría</th><th>Precio</th><th>Stock</th><th>Estado</th><th>Mercadito</th><th>Acciones</th></tr></thead>
          <tbody>{products.map(p=><tr key={p.id}><td>{p.title}</td><td>{p.seller}</td><td>{p.category}</td><td>{money(p.price)}</td><td>{p.stock}</td><td>{p.active?'Activo':'Inactivo'}</td><td><span>{p.shopSync?.status==='SINCRONIZADO'?'Sincronizado':'Pendiente'}</span>{p.shopSync?.status!=='SINCRONIZADO'&&(p.sellerId===user.id||user.role==='ADMIN')&&<button className="secondary-button" style={{marginLeft:8}} onClick={()=>retrySync(p)}>Reintentar</button>}</td><td>{(p.sellerId===user.id||user.role==='ADMIN')&&<div className="actions-row"><button className="secondary-button" onClick={()=>edit(p)}>Editar</button>{p.active?<button className="danger-button" onClick={()=>deactivate(p)}>Desactivar</button>:<button className="primary-button" onClick={()=>activate(p)}>Reactivar</button>}</div>}</td></tr>)}
          {!products.length&&<tr><td colSpan="8"><div className="empty-state">Todavía no hay publicaciones.</div></td></tr>}</tbody></table></div>
      </section>
    </>:<section className="content-card">
      <div className="company-label" style={{marginBottom:14}}>HISTORIAL DE VENTAS</div>
      <p className="news-description">Aquí aparecerán las ventas asociadas a tus publicaciones de VORTEX cuando se conecte el registro de pedidos de Mercadito.</p>
      <div className="table-wrap"><table className="product-list"><thead><tr><th>Fecha</th><th>Producto</th><th>Comprador</th><th>Importe</th><th>Estado</th></tr></thead><tbody>
        {sales.filter(s=>s.sellerId===user.id||user.role==='ADMIN'||user.baseAdmin).map(s=><tr key={s.id}><td>{s.createdAt}</td><td>{s.productTitle}</td><td>{s.buyer}</td><td>{money(s.amount)}</td><td>{s.status}</td></tr>)}
        {!sales.length&&<tr><td colSpan="5"><div className="empty-state">No hay ventas registradas todavía.</div></td></tr>}
      </tbody></table></div>
    </section>}
  </div>;
}
