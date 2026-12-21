import { expect,it } from 'vitest'
import {fieldSchema,checkField,loadResult} from '../src/index.js'

const limits={agentMessage:8000,description:4000,update:4000,workspaceMessage:4000,wake:2000,title:160,newWorkspace:160,userContent:16000,channelInput:16000,privateInput:1048576}
it.each(Object.entries(limits))('validates raw UTF-16 for %s',(key,n)=>{
 const field=key as keyof typeof limits
 const schema=fieldSchema(field)
 expect(schema.maxLength).toBe(n)
 expect(()=>checkField(field,'   ')).toThrow()
 for(const sample of ['中','🙂','e\u0301']){
 const value=sample.repeat(Math.floor(n/sample.length))
 for(const input of [value.slice(0,n-sample.length)+'a'.repeat(sample.length-1),value]){
 expect(schema.parse(input)).toBe(input)
 expect(checkField(field,input)).toBe(input)
 }
 const oversized=value+' '
 expect(schema.safeParse(oversized).success).toBe(false)
 expect(()=>checkField(field,oversized)).toThrow(expect.objectContaining({code:'INPUT_TOO_LONG',field:field==='agentMessage'?'message':expect.any(String),accepted:false,actual:n+1,limit:n}))
 }
})
it('rejects a partial result before delivery and keeps the original available',()=>{
 const value={messageId:'id',runId:'run',body:'中'.repeat(32000)+'\n',artifacts:[{id:'f',name:'file'}]}
 expect(()=>loadResult(value,()=>false,Infinity)).toThrow(/attachment/)
 expect(()=>loadResult(value,()=>true,32000)).toThrow(/capacity/)
 expect(loadResult(value,()=>true,Infinity)).toEqual(value)
})
