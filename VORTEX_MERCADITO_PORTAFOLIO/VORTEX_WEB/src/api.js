export async function api(path,{method='GET',body}={}){
  const r=await fetch('/api'+path,{method,headers:body?{'Content-Type':'application/json'}:(method==='POST'?{'Content-Type':'application/json'}:{}),body:body?JSON.stringify(body):(method==='POST'?'{}':undefined),credentials:'same-origin'});
  const data=await r.json().catch(()=>({}));
  if(!r.ok)throw Object.assign(new Error(data.error||`Error ${r.status}`),{status:r.status});
  return data;
}
