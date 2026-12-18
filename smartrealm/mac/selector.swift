import Foundation

struct Choice {
    let name:String
    let score:Double
    let round:Int
}

// Only a lock installed by this process is owned by the policy.
struct Policy:Codable {
    var owned=""
    var since=0
    var challenger=""
    var streak=0
    var lastRound=0

    mutating func decision(fixed:String,current:String,choices:[Choice],now:Int,margin:Double=4)->String?{
        if owned != fixed {self=Policy()}
        guard fixed.isEmpty || fixed==owned else{return nil}
        let valid=choices.filter{now-$0.round<=180 && $0.round<=now+30 && $0.score>0 && $0.score<=100}
        guard let best=valid.sorted(by:{$0.score==$1.score ? $0.name<$1.name : $0.score>$1.score}).first else{
            challenger="";streak=0
            return owned.isEmpty ? nil : ""
        }
        if fixed.isEmpty || fixed != current {return best.name}
        let active=valid.first{$0.name==current}
        if best.name==current || best.score-(active?.score ?? 0)<margin{
            challenger="";streak=0
            return nil
        }
        if challenger != best.name || best.round-lastRound>150 {
            challenger=best.name;streak=0;lastRound=0
        }
        if best.round/60>lastRound/60 {
            streak+=1;lastRound=best.round
        }
        return streak>=3 && now-since>=600 ? best.name : nil
    }
}
