// server.h - 本地 HTTP 服务（供相似图窗口调用）
#pragma once

#include <string>

struct ServerConfig {
    int port = 0;                 // 0 = 随机端口
    std::string token;            // 空则启动时随机生成
    int idleExitSec = 0;          // >0 时，连续 N 秒无心跳则取消任务并退出（防孤儿进程）
    bool quiet = false;
    unsigned long parentPid = 0;  // 监视前端父进程，退出时取消任务并关闭服务
};

// 阻塞运行，返回进程退出码
int runServer(const ServerConfig& cfg);
