import Foundation
var p=Policy()
func choose(_ t:Int,_ b:Double=90,_ lock:String="A",_ active:String="A")->String? {
    p.decision(fixed:lock,current:active,choices:[Choice(name:"A",score:80,round:t),Choice(name:"B",score:b,round:t)],now:t)
}
assert(choose(1200,90,"")=="B")
p=Policy(owned:"A",since:1200)
assert(choose(1260)==nil && choose(1320)==nil && choose(1380)==nil)
assert(choose(1440,83)==nil && p.streak==0)
assert(choose(1740)==nil && choose(1740)==nil && p.streak==1)
assert(choose(1800)==nil && choose(1860)=="B")
assert(choose(1920,90,"A","B")=="B")
assert(choose(1980,90,"C","C")==nil && p.owned.isEmpty)
p=Policy(owned:"A",since:1200)
assert(p.decision(fixed:"A",current:"A",choices:[],now:3000)=="")
print("startup, cooldown, margin, repeat, streak, failure, manual and stale OK")
var noisy=Policy(owned:"A",since:100)
for t in [1500,1560,1620] {
    assert(noisy.decision(fixed:"A",current:"A",choices:[Choice(name:"A",score:80,round:t),Choice(name:"B",score:85,round:t)],now:t,margin:6)==nil)
}
assert(noisy.streak==0)
let finalRule=["type":"Match","proxy":"SmartRealm","payload":""]
assert(acceptsRouting([finalRule],mixin:nil))
let hosts=["api.ipify.org","www.gstatic.com","sub.example.com"]
let sample=(["prepend-rules:"]+hosts.map{"- DOMAIN,"+$0+",SmartRealm"}+["- GEOSITE,cn,DIRECT"]).joined(separator:"\n")
var rows=hosts.map{["type":"Domain","proxy":"SmartRealm","payload":$0]}+[["type":"GeoSite","proxy":"DIRECT","payload":"CN"],finalRule]
assert(acceptsRouting(rows,mixin:sample))
assert(acceptsRouting(rows,mixin:nil))
assert(!acceptsRouting(Array(rows.prefix(3))+[["type":"AND","payload":"((Network,udp) && (DstPort,443))","proxy":"DIRECT"],finalRule],mixin:nil))
rows[3]["payload"]="google"
assert(!acceptsRouting(rows,mixin:sample))
rows[3]["payload"]="cn"
rows[4]["proxy"]="DIRECT"
assert(!acceptsRouting(rows,mixin:sample))
print("original, local split, unexpected bypass and direct fallback guard OK")
let locked=hosts.map{["type":"Domain","proxy":"SmartRealm","payload":$0]}
let managed=locked+[["type":"DomainSuffix","proxy":"DIRECT","payload":"corp.example"],
                    ["type":"Domain","proxy":"REJECT","payload":"private.example"],
                    ["type":"IPCIDR","proxy":"DIRECT","payload":"192.0.2.23/32"],finalRule]
assert(acceptsRouting(managed,mixin:nil))
assert(acceptsRouting(Array(rows.dropLast())+managed,mixin:sample))
for invalid in [["type":"IPCIDR","proxy":"DIRECT","payload":"0.0.0.0/0"],
                ["type":"Match","proxy":"DIRECT","payload":""],
                ["type":"Domain","proxy":"Hop · JMS-test","payload":"corp.example"]] {
    assert(!acceptsRouting(locked+[invalid,finalRule],mixin:nil))
}
if let file=ProcessInfo.processInfo.environment["SR_TEST_RULES"] {
    let data=try Data(contentsOf:URL(fileURLWithPath:file))
    let json=try JSONSerialization.jsonObject(with:data) as! [String:Any]
    assert(acceptsRouting(json["rules"] as! [[String:Any]],mixin:nil))
}
print("managed routing, protected pins, legacy mixin and forbidden targets OK")
