import { createTranslator } from "../src/bing.ts"

const translator = createTranslator({})
const text = [
  "Let me think about this. The user wants a side panel that translates reasoning.",
  "First I need the reasoning parts from the session store, then I call the server.",
  "长一点的段落也没问题，这里是中文，用来测试自动检测。",
].join("\n")

const started = Date.now()
console.log(await translator.translate(text, "zh-Hans"))
console.log("first call ms", Date.now() - started)

const again = Date.now()
console.log(await translator.translate(text, "zh-Hans"))
console.log("cached ms", Date.now() - again)


