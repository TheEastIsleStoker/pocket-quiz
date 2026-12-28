Pocket Quiz V2.0 — 本地硬盘存档目录
=====================================

data/progress.json
  个人学习进度（统计记录、偏好、作答流水、顺序进度、导入题库、未完成会话等）。
  由「开始刷题.command」/「开始刷题.bat」/ `npm start` 启动的本地持久化服务写入，
  仅监听 127.0.0.1，不会上传到网络。

Git 隔离说明
  data/* 已被仓库根目录 .gitignore 忽略，progress.json 及其滚动备份
  （progress.json.prev、*.corrupt.*、*.future.*、*.tmp）都属于个人数据，
  不会被 git add / git commit 提交，也不会在 git pull 时产生冲突。
  本文件 data/README.txt 是唯一被 Git 跟踪的说明文件。

备份与恢复
  应用内「题库与存档」仍可随时导出完整 JSON 备份；也可以直接复制 progress.json。
  如果 progress.json 损坏或来自更高版本，服务会拒绝覆盖并在界面给出警告，
  只有明确确认强制恢复时才会先备份为 progress.json.corrupt.<时间戳> 再写入。

不使用本地服务时
  直接双击 index.html 或部署到 GitHub Pages 仍使用浏览器存储（IndexedDB / localStorage），
  完全不需要本目录或本地服务。
