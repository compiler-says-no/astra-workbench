const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'skydive.js'), 'utf8');
const m = src.match(/function extractNextJson\(text, from\) \{[\s\S]*?\n  \}/);
if (!m) throw new Error('extractNextJson not found');
const extractNextJson = eval('(' + m[0] + ')');

function feedAll(text) {
  const out = [];
  let cursor = 0;
  for (;;) {
    const n = extractNextJson(text, cursor);
    if (!n) break;
    cursor = n.end;
    if (n.value) {
      const list = Array.isArray(n.value.actions) ? n.value.actions : n.value.action ? [n.value] : [];
      out.push(...list);
    }
  }
  return out;
}

let pass = 0, fail = 0;
function eq(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + ' 得到 ' + JSON.stringify(got) + ' 期望 ' + JSON.stringify(want)); }
}

// 1 NDJSON 逐行
eq('NDJSON 三个动作逐行解析', feedAll('{"action":"click","x":10,"y":20}\n{"action":"type","text":"你好"}\n{"action":"key","keys":"Enter"}').map(a => a.action), ['click', 'type', 'key']);

// 2 批处理数组
eq('批处理数组一次解析', feedAll('{"actions":[{"action":"click","x":1,"y":2},{"action":"type","text":"a"}]}').length, 2);

// 3 不完整时返回 null（模拟流式只到一半）
eq('半个动作不提前执行', extractNextJson('{"action":"click","x":10,', 0), null);

// 4 带代码围栏
eq('代码围栏内 JSON 也能取', feedAll('```json\n{"action":"open_app","name":"Safari"}\n```').map(a => a.action), ['open_app']);

// 5 前后夹带解释文字
const mixed = '我先点搜索框：{"action":"click","x":5,"y":6}\n然后输入{"action":"type","text":"hi"}';
eq('夹带说明文字仍能逐行取', feedAll(mixed).map(a => a.action), ['click', 'type']);

// 6 提前一步可用（第一行完整即可执行）
const partial = '{"action":"click","x":5,"y":6}\n{"action":"ty';
const first = extractNextJson(partial, 0);
eq('首行动作可立即执行', first && first.value.action, 'click');
eq('第二行未完成不返回', extractNextJson(partial, first.end), null);

// 7 字符串里的花括号不打断解析
eq('字符串内花括号不破坏解析', feedAll('{"action":"type","text":"a{b}c"}').length, 1);

console.log('\n结果：' + pass + '/' + (pass + fail) + ' 通过');
process.exit(fail ? 1 : 0);
