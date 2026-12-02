# Bot 头像预览

在仓库根目录启动本地预览。

```sh
python3 -m http.server 5173 --bind 127.0.0.1 --directory apps/desktop/tools/bot-avatar-studio
```

打开 [本地预览](http://127.0.0.1:5173/)，可切换手绘漫画、纯色和毛绒。移动鼠标可改变视线，点击头像可触发回弹。

毛绒材质使用 Bloub 的毛毡贴图，来源和许可见 [Bloub 许可](assets/bloub-LICENSE.txt)。
