export type TextEscape=(value:string)=>string;

/** Existing *yellow* markers stay unchanged; ^red^ markers take precedence. */
export function highlightNewsText(value:string,escape:TextEscape,yellowClass='yellow',redClass='red'){
  const text=String(value??'');
  if(!text.includes('^'))return text.split('*').map((part,index)=>index%2?`<span class="${yellowClass}">${escape(part)}</span>`:escape(part)).join('');
  let output='',plain='',yellow=false;
  const flush=()=>{if(!plain)return;output+=yellow?`<span class="${yellowClass}">${escape(plain)}</span>`:escape(plain);plain='';};
  for(let i=0;i<text.length;){
    if(text[i]==='^'){
      const end=text.indexOf('^',i+1);
      if(end>=0){flush();output+=`<span class="${redClass}">${escape(text.slice(i+1,end))}</span>`;i=end+1;continue;}
    }
    if(text[i]==='*'){flush();yellow=!yellow;i++;continue;}
    plain+=text[i++];
  }
  flush();
  return output;
}
