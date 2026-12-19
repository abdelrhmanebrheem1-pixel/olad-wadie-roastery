export async function api<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData)) headers.set('content-type', 'application/json');
  if (options.method && !['GET','HEAD'].includes(options.method.toUpperCase())) headers.set('x-requested-with','fetch');
  const res = await fetch(path, { ...options, headers, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `حدث خطأ (${res.status})`);
  return data as T;
}
export const post = (path:string, body:any) => api(path,{method:'POST',body:JSON.stringify(body)});
export const put = (path:string, body:any) => api(path,{method:'PUT',body:JSON.stringify(body)});
export const patch = (path:string, body:any) => api(path,{method:'PATCH',body:JSON.stringify(body)});
export const del = (path:string) => api(path,{method:'DELETE'});
export const money = (n:number|string|undefined) => `${Number(n||0).toLocaleString('ar-EG',{maximumFractionDigits:2})} ج.م`;
export const qs = (o:Record<string,any>) => { const p=new URLSearchParams(); Object.entries(o).forEach(([k,v])=>{if(v!==undefined&&v!==null&&v!=='')p.set(k,String(v))}); return p.toString(); };
export async function upload(file:File,kind:string){const fd=new FormData();fd.append('file',file);fd.append('kind',kind);return api<{url:string,image_id:string}>('/api/admin/upload',{method:'POST',body:fd});}

export async function uploadPaymentProof(file:File){const fd=new FormData();fd.append('file',file);return api<{url:string}>('/api/payment-proof/upload',{method:'POST',body:fd});}
