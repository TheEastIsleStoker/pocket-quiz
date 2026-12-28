此目录用于存放【仅限你自己本地使用】的私有 .json 题库（已被 .gitignore 忽略）。

- 你放入这里的 .json 文件以及生成的 banks/_local_manifest.js、banks/_local_chunks/ 不会被 Git 追踪；
- 即使仓库作者后续在 GitHub 推送了新的官方题库，你执行 git pull 也绝不会产生合并冲突；
- 如果你是仓库维护者、想把新题库推送到 GitHub 共享给所有人，请把 .json 直接放到上一级 banks/（或 banks/科目名/）目录中，不要放到 local/ 里。
