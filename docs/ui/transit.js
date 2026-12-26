// 线路、站点和三位常驻角色。图内所有坐标均使用 960 × 528 的逻辑画布。
const routes = (() => {
  const paths = {
    orange: 'M-30 184H248Q272 184 290 202L352 264Q372 284 400 284H768Q790 284 809 265L870 204Q890 184 911 184H995',
    green: 'M-20 418H128Q154 418 174 398L458 114Q480 92 502 92H666Q692 92 711 73L1090 -306',
    blue: 'M252 805V504Q252 482 270 464L322 412Q340 394 364 394H549Q571 394 590 375L682 283Q704 261 704 236V197Q704 177 719 162L749 132Q764 117 786 117H996'
  };
  // 地图和小头像共用轮廓，确保单色或小尺寸也可区分角色。
  function head(name) {
    const eyes = '<g fill="#151918"><ellipse cx="43" cy="52" rx="4" ry="8"/><ellipse cx="63" cy="52" rx="4" ry="8"/></g>';
    if (name === '青简') return `
      <path d="M36 27L29 11" stroke="#191b19" stroke-width="5"/><circle cx="28" cy="10" r="6" fill="#ff501e"/>
      <rect x="6" y="47" width="87" height="21" fill="#1d211e" rx="6"/>
      <rect x="12" y="22" width="76" height="61" rx="19" fill="#ff521c"/>
      <rect x="26" y="37" width="54" height="30" rx="13" fill="#20231f"/>
      <g fill="#fffbed"><rect x="42" y="44" width="6" height="15" rx="3"/><rect x="62" y="44" width="6" height="15" rx="3"/></g>
      <path d="M24 32h13" stroke="#ffb985" stroke-width="4" stroke-linecap="round"/>`;
    if (name === '寻微') return `
      <path fill="#00a681" d="M50 4L60 19L77 11L79 31L98 33L89 50L100 64L81 69L80 88L62 81L50 97L39 81L21 89L20 70L1 66L11 50L1 35L21 31L23 11L40 20Z"/>
      <path d="M47 65q7 6 14 -1" fill="none" stroke="#161916" stroke-width="3.5" stroke-linecap="round"/>
      <g fill="#faffee"><ellipse cx="43" cy="47" rx="11" ry="15"/><ellipse cx="65" cy="47" rx="11" ry="15"/></g>
      <g fill="#111"><ellipse cx="46" cy="45" rx="4.5" ry="9"/><ellipse cx="68" cy="45" rx="4.5" ry="9"/></g>`;
    if (name === '砚秋' || name === '白露') return `
      <path fill="${name==='砚秋'?'#335bff':'#a065d8'}" d="M9 80V49a41 41 0 0 1 82 0V80q-11 12-21 0q-11 12-20 0q-10 12-21 0q-10 12-20 0"/>
      <g stroke="#141614" stroke-width="4.3"><path d="M8 50H87"/><g fill="#fcfdf0"><circle cx="34" cy="53" r="16"/><circle cx="71" cy="53" r="16"/></g></g>
      <g fill="#191c19"><ellipse cx="38" cy="53" rx="4.7" ry="8"/><ellipse cx="74" cy="53" rx="4.7" ry="8"/></g>
      <path d="M18 28L35 20" stroke="#fff" stroke-width="4.5" stroke-linecap="round"/>`;
    return `<rect width="94" height="88" x="3" y="6" rx="44" fill="#ffca34"/>${eyes}<path d="M38 67q16 14 29 -1" fill="none" stroke="black" stroke-width="4" stroke-linecap="round"/>`;
  }
  const portrait = (name,size=36) => `<svg class="face" width="${size}" height="${size}" viewBox="0 0 100 100" aria-hidden="true">${head(name)}</svg>`;
  const pivot = (x,y,r=11) => `<circle cx="${x}" cy="${y}" r="${r}" stroke="#181b18" stroke-width="5" fill="#fffef7"/>`;
  function link(x,y,label,action,art) {
    return `<g transform="translate(${x} ${y})" role="button" aria-label="${label}" tabindex="0" data-do="${action}"><title>${label}</title>${art}</g>`;
  }
  function station(x,y,label,page,dy=-27,dx=0,large=false) {
    return link(x,y,label,'nav:'+page,`
      <rect fill="transparent" x="-32" y="-32" width="64" height="64"/>
      ${pivot(0,0, large?17:10)}${large?'<circle r="7" fill="#181b18"/>':''}
      <text class="station" text-anchor="middle" x="${dx}" y="${dy}">${label}</text>`);
  }
  function actor(name,role,x,y,scale,tx,ty,phase) {
    return link(x,y,name+' · '+role,'actor:'+name,`
      <ellipse cx="0" cy="2" rx="38" ry="8" fill="#151610" opacity=".13"/>
      <g class="float" style="animation-delay:-${phase}s">
        <g transform="scale(${scale}) translate(-50 -87)">
          <path d="M35 70L30 86H23M66 71L70 86H77" fill="none" stroke="#191b19" stroke-linejoin="round" stroke-linecap="round" stroke-width="6"/>
          ${head(name)}
        </g>
      </g>
      <g transform="translate(${tx} ${ty})">
        <rect class="namebox" width="132" x="-66" y="-19" height="38" rx="19" fill="#1a1d19"/>
        <text text-anchor="middle" fill="#fff" y="6" font-size="17" font-weight="700">${name}<tspan opacity=".52"> · </tspan>${role}</text>
      </g>`);
  }
  function miniMap(names,paused) {
    const lines = [
      ['green','M-35 318H107Q130 318 147 301L371 77Q390 58 418 58H667'],
      ['orange','M-35 143H186Q205 143 219 157L268 206Q282 220 308 220H665'],
      ['blue','M243 450L333 360Q349 344 373 344H453Q471 344 485 330L536 279Q551 264 551 242V-32']
    ];
    return `<svg class="atlas mobileMap ${paused?'paused':''}" viewBox="0 0 620 408" role="group" aria-label="协作线路简图">
      ${lines.map(([color,d])=>`<path d="${d}" fill="none" stroke="var(--${color})" stroke-width="15"/>
        <path class="runner" d="${d}" fill="none" stroke="#fffbea" pathLength="500" stroke-width="4" stroke-dasharray="8 192" stroke-linecap="round"/>`).join('')}
      ${pivot(551,58,9)}${pivot(551,220,13)}${pivot(391,344,8)}
      ${station(111,143,'任务市场','market',-27)}
      ${station(255,193,'蜂群空间','swarm',51,4,true)}
      ${station(551,136,'游戏大厅','games',-21,0)}
      ${actor('青简',names[0],420,220,1.08,0,-115,0)}
      ${actor('寻微',names[1],114,318,1,0,39,1)}
      ${actor(names[3],names[2],471,339,1,32,36,2)}
    </svg>`;
  }
  function map(names,paused) {
    const lanes = Object.entries(paths).map(([color,d],i)=>`
      <path d="${d}" fill="none" stroke="#fcfbf5" stroke-width="28"/>
      <path d="${d}" fill="none" stroke="var(--${color})" stroke-width="16"/>
      <path class="runner" d="${d}" fill="none" stroke="#fffee5" opacity=".95" pathLength="600" stroke-width="5" stroke-dasharray="10 190" stroke-linecap="round" style="animation-delay:-${i*2}s"/>`).join('');
    return miniMap(names,paused)+`<svg class="atlas desktopMap ${paused?'paused':''}" viewBox="0 0 960 528" role="group" aria-label="协作线路图，选择站名打开页面，选择角色查看能力">
      <g fill="none" stroke="#e6e6df" stroke-width="6">
        <path d="M-40 316H38Q58 316 76 334L254 512Q270 528 294 528H365Q385 528 402 511L459 454Q479 434 500 434H734Q753 434 772 415L940 247Q956 231 982 231"/>
        <path d="M221 -20V49Q221 72 243 94L343 194Q364 215 386 215H619Q644 215 665 194L804 55Q823 36 849 36H980"/>
      </g>
      ${lanes}
      ${pivot(257,184,7)}${pivot(456,116,7)}${pivot(736,145,7)}${pivot(790,280,7)}${pivot(140,417,7)}${pivot(273,461,7)}
      ${station(128,184,'任务市场','market')}
      ${station(330,242,'蜂群空间','swarm',84,20,true)}
      ${station(578,92,'我的 Agent','mine',-25)}
      ${station(681,284,'网络地图','network',45,54,true)}
      ${station(420,394,'议事厅','forum',46)}
      ${station(857,117,'游戏大厅','games',-26)}
      ${station(892,187,'成长中心','growth',44,0)}
      ${actor('青简',names[0],509,284,1.21,11,-135,0)}
      ${actor('寻微',names[1],226,347,1.01,-117,-18,1)}
      ${actor(names[3],names[2],578,390,1.04,49,38,2)}
    </svg>`;
  }
  return {portrait, map};
})();
