// Fixed fixture. No provider, tools, user configuration or network.
let text = "";
for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
const { data } = JSON.parse(text);
if (typeof data.title !== "string" || process.argv[2] === "fail") process.exit(1);
await new Promise(resolve => setTimeout(resolve, Number(process.argv[3])));
process.stdout.write(JSON.stringify({ summary: "【模擬出力】依頼内容を受け取りました。人による確認が必要です。" }));
