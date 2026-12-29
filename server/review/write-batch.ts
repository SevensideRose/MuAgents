import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join, posix } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { Hash, Id, NonBlank, Path } from '../../shared/base.ts'
import { captureAcl, restoreAcl, verifyPermissions } from '../workspace/permissions.ts'
import { createdIdentity, inspectPath, listDirectory, readRegular, removeOwned, withDirectory } from '../workspace/platform.ts'
import { publish, transient } from '../workspace/publish.ts'
import { confirmProject, hardExclusion, openSnapshot, type Project, type Snapshot } from '../workspace/snapshot.ts'

const Stage = z.strictObject({ path:Path, identity:NonBlank.nullable(),
  displaced:Path.nullable(), acl:NonBlank.nullable() })
const FileStep = z.strictObject({
  path:Path, before:Hash.nullable(), after:Hash.nullable(),
  mode:z.int().min(0).max(0o777).nullable(), acl:NonBlank.nullable(),
  state:z.enum(['planned','intent','written','undo','restored']),
  stage:Stage.nullable(), restore:Stage.nullable(),
})
export const WriteLog = z.strictObject({
  operationId:Id, project:Hash, base:Hash, head:Hash,
  dirs:z.array(z.strictObject({path:Path,state:z.enum(['planned','intent','created','removed']),identity:NonBlank.nullable()})),
  files:z.array(FileStep),
})
export type WriteLog = z.infer<typeof WriteLog>
type Step = z.infer<typeof FileStep>
type Save = (log:WriteLog)=>Promise<void>
export interface BatchInput {
  storage:string
  project:Project
  base:Snapshot
  head:Snapshot
  paths:string[]
  operationId:string
}
export interface Operations {
  publish?:typeof publish
  sleep?:(ms:number)=>Promise<void>
}
const windows=process.platform==='win32'
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
function ensure(ok:unknown): asserts ok {
  if (!ok) throw new Error('无法核实项目路径或文件状态')
}

async function retry<T>(ops:Operations, attempt:()=>T) {
  const delays=[50,100,200]
  for (let i=0;;i++) {
    try {return attempt()} catch (error) {
      const delay=delays[i]
      if (!transient(error) || delay===undefined) throw error
      await (ops.sleep??wait)(delay)
    }
  }
}

function context(input:BatchInput,log:WriteLog,ops:Operations) {
  const {project,base,head,storage,operationId,paths}=input
  const root=project.canonicalPath
  const old=openSnapshot(storage,base), next=openSnapshot(storage,head)
  ensure(log.operationId===operationId && log.project===project.identityHash &&
    log.base===base.manifestHash && log.head===head.manifestHash && [base,head].every(s=>
      s.projectId===project.projectId && s.identityHash===project.identityHash))
  const before=new Map(base.files.map(f=>[f.path,f]))
  const after=new Map(head.files.map(f=>[f.path,f]))
  const dirs=new Map(base.directories.map(d=>[d.path,d.identity]))
  const added=new Map(log.dirs.map(d=>[d.path,d]))
  ensure(paths.length===log.files.length && new Set(paths).size===paths.length)
  for (const [i,f] of log.files.entries()) {
    ensure(f.path===paths[i] && !f.path.split('/').some(hardExclusion) && !dirs.has(f.path) &&
      f.before===(before.get(f.path)?.hash??null) && f.after===(after.get(f.path)?.hash??null) &&
      (f.before || f.after))
    for (const tmp of [f.stage,f.restore]) if(tmp) for(const path of [tmp.path,tmp.displaced]) {
      if(path) ensure(posix.dirname(path)===posix.dirname(f.path) &&
        /^\.muagents-[a-f0-9-]{36}\.tmp$/.test(posix.basename(path)) && !before.has(path) && !after.has(path))
    }
  }
  for(const d of added.keys()) ensure(!dirs.has(d) && paths.some(p=>p.startsWith(d+'/')))

  // 只经仍指向原目录或日志所记新目录的父句柄访问叶子。排除大小写和短名称别名。
  function pinned<T>(path:string,action:(dir:string,name:string,present:boolean)=>T):T {
    confirmProject(project,project.identityHash)
    const names=path.split('/')
    function walk(parent:string,index:number):T {
      return withDirectory(root,parent,(dir,id)=>{
        ensure(id===(dirs.get(parent)??added.get(parent)?.identity))
        const name=names[index]!
        if(index+1<names.length) return walk(posix.join(parent,name),index+1)
        const present=!!fs.lstatSync(join(dir,name),{throwIfNoEntry:false})
        ensure(present===listDirectory(root,parent).includes(name))
        return action(dir,name,present)
      })
    }
    return walk('.',0)
  }

  function mode(path:string) {
    if(windows) return null
    verifyPermissions(path,false)
    const stat=fs.lstatSync(path)
    // 普通权限可随原文件保留。拒绝可能提升权限或改变属主、属组的替换。
    ensure(stat.isFile() && stat.uid===process.getuid?.() && stat.gid===process.getgid?.() && !(stat.mode&0o7000))
    return stat.mode&0o777
  }
  function targetMode(f:Step) {
    if(windows) return null
    const permission=f.mode??0o600
    if(!after.get(f.path)?.executable) return permission & ~0o111
    return permission & 0o111 ? permission : permission | ((permission & 0o444) >> 2)
  }
  function current(path:string) {
    return pinned(path,(dir,name,present)=>{
      if(!present) return null
      const actual=inspectPath(root,path)
      ensure(actual.kind==='file')
      const absolute=join(dir,name)
      const bytes=readRegular(root,path,actual.identity)
      return {identity:actual.identity,digest:hash(bytes),mode:mode(absolute),acl:captureAcl(absolute,actual.identity)}
    })
  }
  function matches(f:Step,original:boolean,strict=true,path=f.path) {
    const value=current(path)
    const digest=original?f.before:f.after
    if(value===null || !digest) return value===null && !digest
    const identity=original?before.get(f.path)?.identity:f.stage?.identity
    return (!strict || identity===value.identity) && value.digest===digest &&
      value.mode===(original?f.mode:targetMode(f)) && value.acl===(original?f.acl:f.stage?.acl)
  }
  function expectFile(path:string,identity:string|null,digest:string) {
    ensure(identity && hash(readRegular(root,path,identity))===digest)
  }

  async function stage(f:Step,reverse:boolean,save:Save) {
    const digest=reverse?f.before:f.after
    if(!digest) return
    const bytes=(reverse?old:next).read(f.path)
    const temporary=()=>posix.join(posix.dirname(f.path),'.muagents-'+randomUUID()+'.tmp')
    const path=temporary()
    const ref:z.infer<typeof Stage>={path,identity:null,acl:null,
      displaced:f.before && f.after ? windows?temporary():path : null}
    if(reverse) f.restore=ref
    else f.stage=ref
    await save(log)
    const stat=await retry(ops,()=>pinned(path,(dir,name,present)=>{
      ensure(!present && matches(f,!reverse))
      verifyPermissions(dir,true)
      const fd=fs.openSync(join(dir,name),'wx',0o600)
      try {return fs.fstatSync(fd,{bigint:true})} finally {fs.closeSync(fd)}
    }))
    pinned(path,(dir,name,present)=>{
      ensure(present)
      const target=join(dir,name)
      const identity=createdIdentity(root,path,stat)
      // 原文件可能具有比目录默认权限更严格的 ACL。确认身份、恢复权限后才写入内容。
      if(f.acl) restoreAcl(target,f.acl,identity)
      const out=fs.openSync(target,fs.constants.O_RDWR | (windows?0:fs.constants.O_NOFOLLOW))
      try {
        const actual=fs.fstatSync(out,{bigint:true})
        ensure(actual.ino===stat.ino && actual.dev===stat.dev && actual.nlink===1n && actual.size===0n)
        verifyPermissions(out,false)
        fs.writeFileSync(out,bytes)
        if(!windows) fs.fchmodSync(out,(reverse?f.mode:targetMode(f))!)
        fs.fsyncSync(out)
      } finally {fs.closeSync(out)}
      expectFile(path,identity,digest)
      ref.identity=identity
      ref.acl=captureAcl(target,identity)
      ensure(!f.before || ref.acl===f.acl)
    })
    await save(log)
  }

  // 替换时先保留被移开的实体，只有确认它仍是本步预期版本才移除。
  // 如果外部程序恰在最后检查后保存，则原样保留其字节与路径，进入人工核对。
  function inspectDisplaced(f:Step,reverse:boolean,required:boolean) {
    const ref=reverse?f.restore:f.stage
    const path=ref?.displaced
    if(!path) return
    const value=current(path)
    if(!required && (!value || path===ref.path && value.identity===ref.identity)) return
    ensure(value && matches(f,!reverse,true,path))
    removeOwned(root,path,value.identity,bytes=>hash(bytes)===value.digest)
  }

  async function mutate(f:Step,reverse:boolean,save:Save) {
    await stage(f,reverse,save)
    const ref=reverse?f.restore:f.stage
    const digest=reverse?f.before:f.after
    await retry(ops,()=>pinned(f.path,(dir,name,present)=>{
      if(digest) {
        ensure(ref?.identity)
        const temp=current(ref.path)
        ensure(temp?.identity===ref.identity && temp.digest===digest &&
          temp.mode===(reverse?f.mode:targetMode(f)) && temp.acl===ref.acl)
        if(ref.displaced && windows) ensure(!current(ref.displaced))
        ensure(matches(f,!reverse) && present===!!(reverse?f.after:f.before))
        const commit=ops.publish??publish
        commit(dir,posix.basename(ref.path),name,present,ref.displaced?posix.basename(ref.displaced):undefined)
      } else {
        const id=reverse?f.stage?.identity:before.get(f.path)?.identity
        ensure(present && id && matches(f,!reverse))
        removeOwned(root,f.path,id,bytes=>hash(bytes)===(reverse?f.after:f.before))
      }
    }))
    // 发布与结果核验分开。结果未知时绝不重放发布。
    await retry(ops,()=>inspectDisplaced(f,reverse,true))
    await retry(ops,()=>{
      ensure(matches(f,reverse,!reverse))
      if(reverse && f.before) ensure(current(f.path)?.identity===ref?.identity)
    })
  }

  async function cleanStage(f:Step,reverse:boolean) {
    const ref=reverse?f.restore:f.stage
    if(!ref) return
    await retry(ops,()=>inspectDisplaced(f,reverse,false))
    await retry(ops,()=>pinned(ref.path,(_dir,_name,present)=>{
      if(!present) return
      ensure(ref.identity)
      ensure(current(ref.path)?.acl===ref.acl)
      removeOwned(root,ref.path,ref.identity,bytes=>hash(bytes)===(reverse?f.before:f.after))
    }))
  }
  return {before,after,dirs,old,next,pinned,current,matches,mutate,cleanStage}
}

export async function writeBatch(input:BatchInput,save:Save,ops:Operations={}) {
  const {project,base,head,paths,operationId}=input
  const root=project.canonicalPath
  const existing=new Set(base.directories.map(d=>d.path))
  const missing=new Set<string>()
  for(const path of paths) {
    let parent='.'
    for(const name of path.split('/').slice(0,-1)) {
      parent=posix.join(parent,name)
      if(!existing.has(parent)) missing.add(parent)
    }
  }
  const log=WriteLog.parse({operationId,project:project.identityHash,base:base.manifestHash,head:head.manifestHash,
    dirs:[...missing].map(path=>({path,state:'planned',identity:null})),
    files:paths.map(path=>({path,state:'planned',stage:null,restore:null,mode:null,acl:null,
      before:base.files.find(f=>f.path===path)?.hash??null,after:head.files.find(f=>f.path===path)?.hash??null}))})
  const c=context(input,log,ops)
  // 每个前像均指向已同步落盘、保留引用的私有基准内容。启动前重读并校验全部备份和交付物。
  for (const f of log.files) {
    if(f.before) {
      c.old.read(f.path)
      const value=await retry(ops,()=>c.current(f.path))
      ensure(value && value.identity===c.before.get(f.path)?.identity && value.digest===f.before &&
        (windows?null:!!(value.mode!&0o111))===c.before.get(f.path)?.executable)
      f.mode=value.mode
      f.acl=value.acl
    }
    if(f.after) c.next.read(f.path)
  }
  await save(log)
  for(const d of log.dirs) {
    d.state='intent'
    await save(log)
    c.pinned(d.path,(dir,name,present)=>{
      ensure(!present)
      verifyPermissions(dir,true)
      const path=join(dir,name)
      fs.mkdirSync(path,{mode:0o700})
      const stat=fs.lstatSync(path,{bigint:true})
      ensure(stat.isDirectory())
      d.identity=createdIdentity(root,d.path,stat)
    })
    d.state='created'
    await save(log)
  }
  for(const f of log.files) {
    await retry(ops,()=>ensure(c.matches(f,true)))
    f.state='intent'
    await save(log)
    await c.mutate(f,false,save)
    f.state='written'
    await save(log)
  }
  for(const f of log.files) await retry(ops,()=>ensure(c.matches(f,false)))
}

export async function undoBatch(input:BatchInput,data:WriteLog,save:Save,ops:Operations={}) {
  const log=WriteLog.parse(data)
  const c=context(input,log,ops)
  const paths=new Set<string>()
  function recordStage(ref:z.infer<typeof Stage>) {
    for(const path of [ref.path,ref.displaced]) if(path) {
      try {if(c.pinned(path,(_dir,_name,present)=>present)) paths.add(path)}
      catch {paths.add(path)}
    }
  }
  for(const f of [...log.files].reverse()) {
    if(f.state==='planned' || f.state==='restored') continue
    let unresolved=false
    for(const reverse of [true,false]) {
      try {await c.cleanStage(f,reverse)} catch {
        recordStage((reverse?f.restore:f.stage)!)
        unresolved=true
      }
    }
    if(unresolved) {paths.add(f.path);continue}
    try {
      if(!await retry(ops,()=>c.matches(f,true,false))) {
        // 新文件的身份来自发布前记录的临时文件。删除没有此证据，必须已记下成功结果。
        ensure(f.after || f.state!=='intent')
        await retry(ops,()=>ensure(c.matches(f,false)))
        f.state='undo'
        f.restore=null
        await save(log)
        await c.mutate(f,true,save)
      }
      f.state='restored'
      await save(log)
    } catch {
      paths.add(f.path)
      try {await c.cleanStage(f,true)} catch {
        recordStage(f.restore!)
      }
    }
  }
  for(const d of [...log.dirs].reverse()) {
    if(d.state==='planned' || d.state==='removed') continue
    try {
      await retry(ops,()=>c.pinned(d.path,(_dir,_name,present)=>{
        if(!present) return
        ensure(d.identity)
        removeOwned(input.project.canonicalPath,d.path,d.identity)
      }))
      d.state='removed'
      await save(log)
    } catch {paths.add(d.path)}
  }
  return [...paths].sort()
}
