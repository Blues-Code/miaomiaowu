import Foundation
import CryptoKit
import Network

enum Failure:Error {case invalid}
let root=FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/SmartRealm Monitor")
let keyFile=root.appendingPathComponent("device.key")
let idFile=root.appendingPathComponent("device.id")
let url="https://sub.example.com/api/smartrealm/overview"
func curl(_ args:[String], body:Data?=nil)throws->Data{
    let p=Process(),output=Pipe(),input=Pipe()
    p.executableURL=URL(fileURLWithPath:"/usr/bin/curl")
    p.arguments=["-q","--silent","--fail","--show-error","--max-time","12"]+args
    p.standardOutput=output
    p.standardInput=input
    try p.run()
    if let b=body {input.fileHandleForWriting.write(b)}
    input.fileHandleForWriting.closeFile()
    let data=output.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    guard p.terminationStatus==0 else {throw Failure.invalid}
    return data
}
let suffix=" → SmartRealm"
let local="http://127.0.0.1:10814"
let endpoint="https://www.gstatic.com/generate_204"
let socks=["--noproxy","","--proxy","socks5h://127.0.0.1:10808"]
let loop=["--noproxy","*"]
let pinned="192.0.2.10"
typealias Object=[String:Any]
func json(_ data:Data)throws->Object{
    guard let d=try JSONSerialization.jsonObject(with:data) as? Object else {throw Failure.invalid}
    return d
}
func read(_ path:String)throws->Object{try json(curl(loop+[local+path]))}
struct State {
    let node:String, fixed:String, routes:[String]
    let delay:Int
    let history:[String:[[Int]]]
    init()throws{
        let cfg=try read("/configs")
        let rules=try read("/rules")["rules"] as? [Object]
        guard cfg["mode"] as? String=="rule",cfg["mixed-port"] as? Int==10808,
              let controlHost=URL(string:url)?.host, let rules, acceptsRouting(rules,mixin:try? String(contentsOf:root.deletingLastPathComponent().appendingPathComponent("v2rayN/guiConfigs/Mixin.yaml"),encoding:.utf8),controlHost:controlHost),
              let all=try read("/proxies")["proxies"] as? [String:Object],
              let g=all["SmartRealm"],g["type"] as? String=="URLTest",
              let names=g["all"] as? [String],!names.isEmpty,names.count<=150,
              let current=g["now"] as? String,names.contains(current),let lock=g["fixed"] as? String,
              lock.isEmpty || names.contains(lock) else {throw Failure.invalid}
        let fmt=ISO8601DateFormatter()
        fmt.formatOptions=[.withInternetDateTime,.withFractionalSeconds]
        let seconds=ISO8601DateFormatter()
        var samples=[String:[[Int]]]()
        for name in names {
            let hop="Hop · "+name.dropLast(suffix.count)
            guard name.hasSuffix(suffix),name.hasPrefix("JMS-") || name.hasPrefix("WgetCloud-"),
                  all[name]?["type"] as? String=="Vless",all[name]?["dialer-proxy"] as? String==hop,
                  all[hop] != nil else {throw Failure.invalid}
            let extra=all[name]?["extra"] as? [String:Object]
            let records=extra?[endpoint]?["history"] as? [Object] ?? []
            samples[String(name.dropLast(suffix.count))]=records.suffix(10).compactMap{ row -> [Int]? in
                guard let raw=row["time"] as? String,let date=fmt.date(from:raw) ?? seconds.date(from:raw),
                      let ms=row["delay"] as? Int, (0...60000).contains(ms) else{return nil}
                return [Int(date.timeIntervalSince1970),ms]
            }
        }
        history=samples
        node=String(current.dropLast(suffix.count))
        fixed=String(lock.dropLast(suffix.count))
        routes=names.map{String($0.dropLast(suffix.count))}
        delay=samples[String(current.dropLast(suffix.count))]?.last?.last ?? 0
    }
}
func exitIP()throws->String{
    let ip=String(decoding:try curl(socks+["https://api.ipify.org"]),as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)
    guard IPv4Address(ip) != nil else {throw Failure.invalid}
    return ip
}
func measure()->[Int]{
    let empty=[0,0]
    guard let data=try? curl(socks+["-w","%{http_code} %{num_connects} %{time_total}\\n","-o","/dev/null",endpoint,"-o","/dev/null",endpoint]) else{return empty}
    let rows=String(decoding:data,as:UTF8.self).split(separator:"\n").map{$0.split(separator:" ")}
    guard rows.count==2,rows.allSatisfy({$0.count==3 && $0[0]=="204"}),rows[0][1]=="1" else{return empty}
    var times=rows.map{Int(((Double($0[2]) ?? 0)*1000).rounded())}
    if rows[1][1] != "0" {times[1]=0}
    return times
}
func test(_ name:String)->Int{
    let safe=(name+suffix).addingPercentEncoding(withAllowedCharacters:.alphanumerics)!
    let path="/proxies/"+safe+"/delay?url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204&timeout=5000&expected=204"
    return (try? read(path)["delay"] as? Int) ?? 0
}
final class Scores:@unchecked Sendable{
    let lock=NSLock()
    var values=[String:Int]()
    func record(_ key:String,_ delay:Int){lock.lock();values[key]=delay;lock.unlock()}
}
func scan(_ routes:[String])->[String:Int]{
    let scores=Scores()
    DispatchQueue.concurrentPerform(iterations:6){ i in
        for j in stride(from:i,to:routes.count,by:6){scores.record(routes[j],test(routes[j]))}
    }
    return scores.values
}
func select(_ name:String)throws{
    let path=local+"/proxies/SmartRealm"
    if name.isEmpty {_=try curl(loop+["-X","DELETE",path])}
    else{
        guard try State().routes.contains(name) else {throw Failure.invalid}
        _=try curl(loop+["-X","PUT","-H","Content-Type: application/json","--data-binary","@-",path],body:JSONSerialization.data(withJSONObject:["name":name+suffix]))
    }
    guard try State().fixed==name else {throw Failure.invalid}
}
func snapshot()throws->Object{
    for _ in 0..<2{
        let g=try State()
        let ip=try exitIP()
        let times=measure()
        let after=try State()
        if after.node==g.node && after.fixed==g.fixed {
            return ["node":g.node,"fixed":g.fixed,"ip":ip,"delay":g.delay,"routes":g.routes,"cold":times[0],"warm":times[1],"history":after.history]
        }
    }
    throw Failure.invalid
}
// Never send business probes from the Mac, even when the controller is unavailable.
func output(_ path:String,_ args:[String])throws->String {
    let p=Process(),pipe=Pipe()
    p.executableURL=URL(fileURLWithPath:path)
    p.arguments=args
    p.standardOutput=pipe
    try p.run()
    let bytes=pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    guard p.terminationStatus==0 else{throw Failure.invalid}
    return String(decoding:bytes,as:UTF8.self).trimmingCharacters(in:.whitespacesAndNewlines)
}

func physicalInterface()throws->String {
    let routes=try output("/usr/sbin/netstat",["-rn","-f","inet"])
    for line in routes.split(separator:"\n"){
        let fields=line.split(whereSeparator:{$0.isWhitespace})
        if fields.count>=4 && fields[0]=="default" && fields[3].hasPrefix("en") && fields[3].dropFirst(2).allSatisfy({$0.isNumber}){
            return String(fields[3])
        }
    }
    throw Failure.invalid
}
func execute(_ action:String,_ target:String,send:(Object)throws->Void)throws{
    let before=try State()
    var values=[String:Int]()
    var rollback=false
    do{
        switch action{
        case "all":values=scan(before.routes)
        case "measure":break
        case "select","auto":
            if action=="select"{
                guard before.routes.contains(target),test(target)>0,try exitIP()==pinned else {throw Failure.invalid}
            }
            guard try State().fixed==before.fixed else {throw Failure.invalid}
            rollback=true
            try select(action=="auto" ? "" : target)
        default:throw Failure.invalid
        }
        var data=try snapshot()
        guard data["ip"] as? String==pinned else{throw Failure.invalid}
        if action=="select" {guard data["node"] as? String==target,data["fixed"] as? String==target else {throw Failure.invalid}}
        if action=="auto" {guard data["fixed"] as? String=="" else {throw Failure.invalid}}
        if action=="all"{data["values"]=values}
        if action=="measure" && data["cold"] as? Int==0 {throw Failure.invalid}
        try send(data)
    }catch{
        if rollback,let g=try? State(),g.fixed==(action=="auto" ? "" : target){try select(before.fixed)}
        throw error
    }
}
// Local only: no config fields or network identifiers leave the Mac.
func audit()throws{
    let state=try State()
    let cfg=try read("/configs")
    let tun=cfg["tun"] as? Object ?? [:]
    let dns=tun["dns-hijack"] as? [String] ?? []
    let routed=tun["enable"] as? Bool==true && tun["auto-route"] as? Bool==true
    let capture=routed && dns.contains(where:{["0.0.0.0:53","any:53","udp://any:53"].contains($0)})
    let disabled=cfg["ipv6"] as? Bool==false
    let ip=try exitIP()
    print("兜底规则 SmartRealm ·",state.routes.count,"条链路 ·",ip)
    print("TUN 自动路由",routed,"DNS 53 接管配置",capture,"核心 IPv6 关闭",disabled)
    print("仅核验代理配置与 IPv4 出口，不覆盖系统旁路或应用自带 DNS。")
    guard capture && disabled && ip==pinned else {throw Failure.invalid}
}
func run()throws{
    if CommandLine.arguments.contains("--audit"){try audit();return}
    if CommandLine.arguments.contains("--enroll") {
        umask(0o077)
        try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        if !FileManager.default.fileExists(atPath:keyFile.path) {
            let k=Curve25519.Signing.PrivateKey()
            try k.rawRepresentation.write(to:keyFile,options:.withoutOverwriting)
            try Data(UUID().uuidString.lowercased().utf8).write(to:idFile,options:.withoutOverwriting)
        }
    }
    if CommandLine.arguments.contains("--verify"){
        let g=try State()
        guard g.fixed.isEmpty else {throw Failure.invalid}
        var best=""
        try execute("all",""){ d in
            let scores=(d["values"] as! [String:Int]).filter{$0.value>0}
            guard let other=scores.filter({$0.key != g.node}).min(by:{$0.value<$1.value}) else {throw Failure.invalid}
            best=other.key
            print("reachable",scores.count,g.routes.count,"target",best,scores[best]!)
        }
        defer{if (try? State().fixed)==best{try? select("")}}
        for a in ["select","measure","auto"]{
            try execute(a,best){d in print(a,d["node"]!,d["fixed"]!,d["ip"]!,d["cold"]!,d["warm"]!)}
        }
        return
    }
    let key=try Curve25519.Signing.PrivateKey(rawRepresentation:Data(contentsOf:keyFile))
    let id=try String(contentsOf:idFile,encoding:.utf8)
    if CommandLine.arguments.contains("--enroll"){
        print(id,key.publicKey.rawRepresentation.base64EncodedString())
        return
    }
    func post(_ kind:String,_ body:Object=[:])throws->Object{
        var m=body
        m["kind"]=kind;m["device"]=id;m["time"]=Int(Date().timeIntervalSince1970)
        let bytes=try JSONSerialization.data(withJSONObject:m)
        let signature=try key.signature(for:bytes).base64EncodedString()
        var transport=socks
        if kind=="access" {
            guard let host=URL(string:url)?.host else{throw Failure.invalid}
            transport=loop+["-4","--interface","if!"+(try physicalInterface()),"--resolve",host+":443:"+pinned]
        }
        return try json(curl(transport+["--max-time",kind=="wait" ? "29":(kind=="access" ? "5":"12"),"-H","Content-Type: application/json","-H","X-SR-Control: 1","-H","X-SR-Signature: "+signature,"--data-binary","@-",url],body:bytes))
    }
    // Each request ends at our own signed API. The Mac never receives a vendor URL.
    func measurePath(_ task:String)throws {
        let start=try State()
        guard try exitIP()==pinned else{throw Failure.invalid}
        var times=Array(repeating:0,count:16)
        let lock=NSLock()
        for batch in 0..<4 {
            let active=try State()
            guard active.node==start.node,active.fixed==start.fixed else{throw Failure.invalid}
            DispatchQueue.concurrentPerform(iterations:4){ offset in
                let i=batch*4+offset
                let begin=DispatchTime.now().uptimeNanoseconds
                guard let reply=try? post("pathStep",["id":task,"index":i]),
                      reply["exit"] as? String==pinned,reply["index"] as? Int==i else{return}
                let elapsed=Int((DispatchTime.now().uptimeNanoseconds-begin)/1_000_000)
                lock.lock();times[i]=elapsed;lock.unlock()
            }
            guard !times[(batch*4)...(batch*4+3)].contains(0) else{throw Failure.invalid}
        }
        guard try exitIP()==pinned else{throw Failure.invalid}
        let end=try State()
        guard start.node==end.node,start.fixed==end.fixed else{throw Failure.invalid}
        _=try post("pathFinish",["id":task,"ip":pinned,"node":end.node,"times":times])
    }
    if CommandLine.arguments.contains("--path-start"){
        guard try exitIP()==pinned else{throw Failure.invalid}
        print(try post("pathStart")["status"] ?? "no status")
        return
    }
    if CommandLine.arguments.contains("--path-read"){
        let data=try post("pathRead")
        print(String(decoding:try JSONSerialization.data(withJSONObject:data),as:UTF8.self))
        return
    }
    let consent=root.appendingPathComponent("share-network.enabled")
    func sendAccess()throws{
        guard FileManager.default.fileExists(atPath:consent.path) else{throw Failure.invalid}
        let name=try output("/usr/sbin/scutil",["--get","ComputerName"])
        _=try post("access",["computer":name])
    }
    if CommandLine.arguments.contains("--check-access"){
        let report=try post("selfCheck")
        guard let a=report["access"] as? Object, let ip=a["source"] as? String,
              let region=a["region"] as? String,let isp=a["isp"] as? String,
              a["computer"] as? String == (try output("/usr/sbin/scutil",["--get","ComputerName"])),
              report["ip"] as? String==pinned,ip != pinned,IPv4Address(ip) != nil else{throw Failure.invalid}
        print("设备名匹配，接入",ip.split(separator:".").prefix(2).joined(separator:".")+".*.*",region,isp,"出口",pinned)
        return
    }
    let policyPath=root.appendingPathComponent("selection.json")
    var policy=(try? JSONDecoder().decode(Policy.self,from:Data(contentsOf:policyPath))) ?? Policy()
    func save()throws{
        try JSONEncoder().encode(policy).write(to:policyPath,options:.atomic)
    }
    func mode(_ lock:String)->String{
        lock.isEmpty ? "native" : lock==policy.owned ? "scored" : "manual"
    }
    func release() {
        guard !policy.owned.isEmpty,let g=try? State(),g.fixed==policy.owned else{return}
        do {try select("");policy=Policy();try save()}catch{}
    }
    func evaluate()throws{
        var sample=try snapshot()
        guard let lock=sample["fixed"] as? String,let current=sample["node"] as? String else{throw Failure.invalid}
        sample["strategy"]=mode(lock)
        let reply=try post("status",sample)
        guard sample["ip"] as? String==pinned else{return}
        let live=try State()
        guard live.fixed==lock else{return}
        let now=Int(Date().timeIntervalSince1970)
        var choices=[Choice]()
        for (name,v) in reply["choices"] as? [String:[Double]] ?? [:] {
            guard v.count==2,live.routes.contains(name),let latest=live.history[name]?.last,
                  latest[1]>0,abs(now-latest[0])<=180 else{continue}
            choices.append(Choice(name:name,score:v[0],round:Int(v[1])))
        }
        let blocked=reply["blocked"] as? [String] ?? []
        let down = !lock.isEmpty && lock==policy.owned && (live.node != lock || live.history[lock]?.last?.last==0 || blocked.contains(lock))
        let best=choices.sorted{$0.score==$1.score ? $0.name<$1.name : $0.score>$1.score}.first
        let active=choices.first{$0.name==live.node}
        let gap=(best?.score ?? 0)-(active?.score ?? 0)
        let recent=(live.history[live.node] ?? []).suffix(5).map{$0[1]}.filter{$0>0}
        let margin:Double = recent.count>=4 && (recent.max() ?? 0)-(recent.min() ?? 0)>180 ? 6 : 4
        let candidate=policy.decision(fixed:lock,current:down ? "" : live.node,choices:choices,now:now,margin:margin)
        let count=policy.streak
        let remaining=max(0,600-(now-policy.since))
        func log(_ cause:String){
            _=try? post("decision",["cause":cause,"active":live.node,"other":best?.name ?? "",
                "gap":(gap*100).rounded()/100,"streak":count,"remaining":remaining,"margin":margin])
        }
        if CommandLine.arguments.contains("--preview"){
            print("Current",current,"eligible",choices.count,"proposal",candidate ?? "hold")
            for item in choices.sorted(by:{$0.score>$1.score}).prefix(5){print(item.name,item.score)}
            return
        }
        try save()
        guard let name=candidate else{
            if mode(lock)=="manual" {log("manual")}
            else if best==nil {log("noData")}
            else if best?.name==live.node {log("best")}
            else if gap<margin {log("margin")}
            else {log(count<3 ? "streak":"cooldown")}
            return
        }
        if name.isEmpty {release();log("release");return}
        guard test(name)>0 else{
            log("retry")
            if down {release()}
            return
        }
        let last=try State()
        guard last.fixed==lock,last.routes==live.routes else{return}
        let old=policy
        do{
            try select(name)
            policy=Policy(owned:name,since:now)
            try save()
            var verified=try snapshot()
            guard verified["node"] as? String==name,verified["fixed"] as? String==name,
                  verified["ip"] as? String==pinned,verified["cold"] as? Int != 0 else{throw Failure.invalid}
            verified["strategy"]="scored"
            _=try post("status",verified)
            log(down ? "failure" : (lock.isEmpty ? "take" : "verifiedSwitch"))
        }catch{
            if let g=try? State(),g.fixed==name {
                try select(down ? "" : lock)
                log("rollback")
                policy=down ? Policy() : old
                try save()
            }
        }
    }
    if CommandLine.arguments.contains("--preview"){try evaluate();return}
    var accessDue=Date.distantPast
    var next=Date.distantPast
    while true{
        do{
            if next<=Date(){
                try evaluate()
                next=Date().addingTimeInterval(45)
            }
            if accessDue<=Date(){
                do {try sendAccess();accessDue=Date().addingTimeInterval(300)}
                catch {accessDue=Date().addingTimeInterval(60)}
            }
            let job=try post("wait",["pathVersion":1])
            guard let action=job["action"] as? String,let task=job["id"] as? String,let target=job["node"] as? String,
                  let until=job["until"] as? Int,until>Int(Date().timeIntervalSince1970) else {continue}
            let previous=policy
            do{
                if action=="fullPath" {try measurePath(task);continue}
                try execute(action,target){ data in
                    if action=="select" || action=="auto" {policy=Policy();try save()}
                    var result=data;result["id"]=task
                    result["strategy"]=mode(data["fixed"] as? String ?? "")
                    _=try post("status",result)
                }
                if action=="auto" {next=Date.distantPast}
            }catch{
                policy=previous;try save()
                _=try post("status",["id":task,"failed":true])
            }
        }catch{
            // If the control channel is lost, never strand the Mac on an unavailable lock.
            if !policy.owned.isEmpty,let g=try? State(),g.fixed==policy.owned,
               g.node != policy.owned || test(policy.owned)==0 {release()}
            throw error
        }
    }
}
@main struct Reporter {static func main(){do{try run()}catch{exit(1)}}}
