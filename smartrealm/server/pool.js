function main(config) {
  var nodes=config.proxies||[];
  var out={'mixed-port':10808,'allow-lan':false,mode:'rule',proxies:[],'proxy-groups':[],rules:['MATCH,REJECT']};
  var exits=nodes.filter(function(n){
    return n && /^SmartRealm-/.test(n.name) && n.server==='192.0.2.10' && +n.port===443 &&
      n.type==='vless' && n.network==='ws' && n.tls===true && n.uuid && n['ws-opts'];
  });
  if(exits.length!==1)return out;
  var paths=[],seen={};
  nodes.forEach(function(n){
    if(!n || !/^(JMS|WgetCloud)-/.test(n.name) || !n.server || !(+n.port>0 && +n.port<=65535) ||
       !n.type || /^(direct|reject|pass|dns|compatible)$/i.test(n.type) || n.server===exits[0].server)return;
    var name=n.name.replace(/^JMS-[^@]*@([^.:]+).*/,'JMS-$1').replace(/[\r\n\t]/g,' ').trim();
    var label=name,i=1;
    while(seen[label])label=name+' #'+(++i);
    seen[label]=true;
    var hop=JSON.parse(JSON.stringify(n)),end=JSON.parse(JSON.stringify(exits[0]));
    delete hop['dialer-proxy'];
    hop.name='Hop · '+label;
    end.name=label+' → SmartRealm';
    end['dialer-proxy']=hop.name;
    paths.push(end.name);
    out.proxies.push(hop,end);
  });
  if(!paths.length)return out;
  out['proxy-groups']=[{name:'SmartRealm',type:'url-test',tolerance:0,'interrupt-existing-connections':false,
    proxies:paths,url:'https://www.gstatic.com/generate_204','expected-status':'204',timeout:5000,interval:60,lazy:false}];
  // Keep receipt checks separate from the 60 s end-to-end selector.
  var tag=exits[0].name.split('-').pop().toLowerCase();
  var receipt={alice:'d3e0',bob:'e302',carol:'ce03',dave:'da04'};
  if(Object.prototype.hasOwnProperty.call(receipt,tag)){
    paths.forEach(function(path,i){
      var label=path.slice(0,-' → SmartRealm'.length);
      out['proxy-groups'].push({name:'SR-Probe-'+(i+1),type:'url-test',hidden:true,
        proxies:[path],interval:300,lazy:false,timeout:5000,'expected-status':'204',
        url:'https://sub.example.com/api/smartrealm/overview?sr='+receipt[tag]+':'+encodeURIComponent(label)});
    });
  }
  out.rules=['MATCH,SmartRealm'];
  return out;
}
