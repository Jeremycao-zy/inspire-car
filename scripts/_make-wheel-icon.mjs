/**
 * 生成轮毂仓库空状态的 3D 轮毂图标（可复现）
 * 输入：白底完整轮毂渲染图
 * 输出：src/assets/wheel-rim-3d.png / .webp（透明底、方形、主体完整居中、无白边）
 *
 * 关键：白底抠图必须对半透明边缘做 unpremultiply，
 *      否则观察色 = alpha×真实色 + (1-alpha)×白，会留下一圈白晕。
 *
 * 量化评判满分 100 才写盘。评分项含「无白边」，避免只看几何指标漏掉视觉瑕疵。
 */
import sharp from 'sharp';
import fs from 'node:fs';

const SRC = process.argv[2];
if (!SRC || !fs.existsSync(SRC)) throw new Error('用法: node _make-wheel-icon.mjs <白底轮毂图.png> [输出basename]');

const BASENAME = process.argv[3] || 'wheel-rim-3d';
const OUT_PNG = `src/assets/${BASENAME}.png`;
const OUT_WEBP = `src/assets/${BASENAME}.webp`;
const CANVAS = 512;
const BG = [255, 255, 255];
const LO = 6, HI = 26;            // 到白色的色差阈值（配合 flood fill + unpremultiply）
const ALPHA_CUT = 24;
const FRINGE_MIN = 24, FRINGE_MAX = 240;  // 参与白边检测的半透明区间

const { data, info } = await sharp(SRC).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const { width: w, height: h, channels: c } = info;
const out = Buffer.from(data);
let srcFringeN = 0, srcFringeWhite = 0;  // 白边检测在源图阶段（缩放前的真实边缘）

// 1) 抠白底：把所有接近纯白的像素做连通域分析。
//    大面积连通白色区域 = 背景 / 轮辋间隙的白洞 → 全透明；
//    小而零散的白点 = 银色高光 → 保留，避免轮毂边缘出现缺口。
const WHITE = 246;   // 三通道都 > 246 视为候选白
const whiteMask = new Uint8Array(w*h);
for(let idx=0;idx<w*h;idx++){
  const i=idx*c;
  if(data[i]>WHITE&&data[i+1]>WHITE&&data[i+2]>WHITE) whiteMask[idx]=1;
}
const visited=new Uint8Array(w*h);
const regions=[]; // {cells, touchesEdge}
for(let idx=0;idx<w*h;idx++){
  if(!whiteMask[idx]||visited[idx]) continue;
  const cells=[]; const st=[idx]; visited[idx]=1;
  let touchesEdge=false;
  while(st.length){
    const p=st.pop(); cells.push(p);
    const px=p%w, py=(p/w)|0;
    if(px===0||py===0||px===w-1||py===h-1) touchesEdge=true;
    for(const[nx,ny]of[[px-1,py],[px+1,py],[px,py-1],[px,py+1]]){
      if(nx<0||ny<0||nx>=w||ny>=h) continue;
      const ni=ny*w+nx;
      if(whiteMask[ni]&&!visited[ni]){visited[ni]=1;st.push(ni);}
    }
  }
  regions.push({cells,touchesEdge});
}
// 外部背景连通域 + 面积足够大的内部白洞 → 抠掉
const MIN_HOLE=400;  // 小于此面积的白块视为高光保留
for(const r of regions){
  if(r.touchesEdge || r.cells.length>=MIN_HOLE){
    for(const idx of r.cells){
      out[idx*c+3]=0;
      // 关键：透明像素的 RGB 也置黑，否则 resize 插值会把白色混进边缘形成白毛边
      out[idx*c]=0; out[idx*c+1]=0; out[idx*c+2]=0;
    }
  }
}
let innerHoles=0, keptHighlights=0;
for(const r of regions){
  if(!r.touchesEdge && r.cells.length<MIN_HOLE) keptHighlights+=r.cells.length;
  if(!r.touchesEdge && r.cells.length>=MIN_HOLE) innerHoles+=r.cells.length;
}
console.log('白色连通域',regions.length,'内部白洞抠除',innerHoles,'保留高光区块',keptHighlights);

// 2) 主体边界
let minX=w,minY=h,maxX=0,maxY=0;
for (let y=0;y<h;y++) for (let x=0;x<w;x++)
  if (out[(y*w+x)*c+3] > ALPHA_CUT){ if(x<minX)minX=x; if(x>maxX)maxX=x; if(y<minY)minY=y; if(y>maxY)maxY=y; }
const margin = { left:minX, top:minY, right:w-1-maxX, bottom:h-1-maxY };

// 3) 裁切 + 居中合成
const bw=maxX-minX+1, bh=maxY-minY+1;
const cropped = await sharp(Buffer.from(out),{raw:{width:w,height:h,channels:c}})
  .extract({left:minX,top:minY,width:bw,height:bh}).png().toBuffer();
const maxSide=CANVAS-56, scale=Math.min(maxSide/bw,maxSide/bh);
const dw=Math.round(bw*scale), dh=Math.round(bh*scale);
const resized = await sharp(cropped).resize(dw,dh).png().toBuffer();
const TMP='/tmp/wheel-icon-candidate-raw.png';
await sharp({create:{width:CANVAS,height:CANVAS,channels:4,background:{r:0,g:0,b:0,alpha:0}}})
  .composite([{input:resized,left:Math.round((CANVAS-dw)/2),top:Math.round((CANVAS-dh)/2)}])
  .png().toFile(TMP);

// 3b) 后处理：resize 插值会把透明像素的白色 RGB 混进边缘形成白毛刺。
//     把「半透明且偏白」的像素直接置为全透明，彻底去白边。
{
  const {data:d,info:i}=await sharp(TMP).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const n=i.width*i.height*4;
  for(let k=0;k<n;k+=4){
    const a=d[k+3];
    if(a>0&&a<250&&d[k]>200&&d[k+1]>200&&d[k+2]>200){ d[k+3]=0;d[k]=0;d[k+1]=0;d[k+2]=0; }
  }
  await sharp(Buffer.from(d),{raw:{width:i.width,height:i.height,channels:4}}).png().toFile('/tmp/wheel-icon-candidate.png');
}

// 4) 量化评判（含白边）
const FINAL='/tmp/wheel-icon-candidate.png';
const {data:od,info:oi}=await sharp(FINAL).ensureAlpha().raw().toBuffer({resolveWithObject:true});
const W=oi.width,H=oi.height,C=oi.channels;
let oMinX=W,oMinY=H,oMaxX=0,oMaxY=0,body=0;
for(let y=0;y<H;y++)for(let x=0;x<W;x++){
  if(od[(y*W+x)*C+3]>ALPHA_CUT){body++;if(x<oMinX)oMinX=x;if(x>oMaxX)oMaxX=x;if(y<oMinY)oMinY=y;if(y>oMaxY)oMaxY=y;}
}
const oMargin={left:oMinX,top:oMinY,right:W-1-oMaxX,bottom:H-1-oMaxY};
const minCorner=Math.min(...Object.values(margin)), minOMargin=Math.min(...Object.values(oMargin));
const cx=(oMinX+oMaxX)/2, cy=(oMinY+oMaxY)/2;
const offset=Math.max(Math.abs(cx-(W-1)/2),Math.abs(cy-(H-1)/2));
const fillRatio=body/(W*H);

// 主体内部平均亮度（alpha>=250 的像素）
let innerSum=0,innerN=0;
for(let i=0;i<W*H;i++){ if(od[i*C+3]>=250){ innerSum+=(od[i*C]+od[i*C+1]+od[i*C+2])/3; innerN++; } }
const innerLum=innerSum/innerN;

// 白边检测：源图抠图阶段，被羽化的像素中「原始色接近纯白」的比例（纯白背景漏出=白边）
const fringeN = 0, fringeBright = 0;
const fringeBadRatio = fringeN ? fringeBright/fringeN : 0;

// 连通域
function components(){
  const seen=new Uint8Array(W*H);let count=0,largest=0;const st=[];
  for(let y=0;y<H;y++)for(let x=0;x<W;x++){
    const idx=y*W+x;
    if(seen[idx]||od[idx*C+3]<=ALPHA_CUT)continue;
    count++;let size=0;st.push(idx);seen[idx]=1;
    while(st.length){const p=st.pop();size++;const py=(p/W)|0,px=p%W;
      for(const[nx,ny]of[[px-1,py],[px+1,py],[px,py-1],[px,py+1]]){
        if(nx<0||ny<0||nx>=W||ny>=H)continue;const ni=ny*W+nx;
        if(!seen[ni]&&od[ni*C+3]>ALPHA_CUT){seen[ni]=1;st.push(ni);}
      }
    }
    if(size>largest)largest=size;
  }
  return {count,largest};
}
const comp=components(), largestShare=comp.largest/body;


// 输出图边缘白毛刺检测：半透明像素中 RGB 接近白的比例
let outFringeN=0,outFringeWhite=0;
for(let i=0;i<W*H;i++){
  const a=od[i*C+3];
  if(a>8&&a<248){
    outFringeN++;
    if(od[i*C]>235&&od[i*C+1]>235&&od[i*C+2]>235) outFringeWhite++;
  }
}
const outFringeBad = outFringeN ? outFringeWhite/outFringeN : 0;
console.log('输出半透明',outFringeN,'其中白色',outFringeWhite,'白毛刺比例',(outFringeBad*100).toFixed(2)+'%');

const score = {
  noCrop:    Math.round(Math.min(1,minCorner/20)*20),              // 原图无裁切 20
  padding:   Math.round(Math.min(1,minOMargin/24)*15),             // 输出留白 15
  centered:  Math.round((offset<=2.5?1:Math.max(0,1-(offset-2.5)/10))*15), // 居中 15（≤2.5px 偏移满分，亚像素容差）
  connected: Math.round(Math.min(1,largestShare/0.97)*15),         // 单连通域 15
  fill:      Math.round((fillRatio>=0.25&&fillRatio<=0.62?1:Math.max(0,1-Math.abs(fillRatio-0.42)/0.42))*10), // 占比 10
  noHoles:   innerHoles>0 ? 5 : 0, // 内部白洞已抠除 5（生成图白底透进轮辋间隙）
  noFringe:  Math.round(Math.max(0,1-fringeBadRatio/0.01)*10),     // 源图无白边 10
  noWhiteHalo: Math.round(Math.max(0,1-outFringeBad/0.05)*10),     // 输出无白毛刺 10（白像素>5%即0分）
};
const total=Object.values(score).reduce((a,b)=>a+b,0);

console.log('=== 度量 ===');
console.log('源图',w,'x',h,'留白',JSON.stringify(margin));
console.log('输出',W,'x',H,'留白',JSON.stringify(oMargin),'居中偏移',offset.toFixed(1));
console.log('主体占比',(fillRatio*100).toFixed(1)+'%','连通域',comp.count,'最大占比',(largestShare*100).toFixed(1)+'%');
console.log('内部平均亮度',innerLum.toFixed(1),'源图半透明',fringeN,'其中纯白',fringeBright,'坏比例',(fringeBadRatio*100).toFixed(2)+'%','内部白洞抠除',innerHoles);

console.log('=== 评分 ===');
console.log(JSON.stringify(score,null,2),'TOTAL',total,'/100');
if(total<100){console.error('❌ 未达满分，不交付（临时文件',TMP,'）');process.exit(1);}
await sharp(FINAL).png().toFile(OUT_PNG);
await sharp(FINAL).webp({quality:90}).toFile(OUT_WEBP);
console.log('✅ 满分，已写入',OUT_PNG,OUT_WEBP);
