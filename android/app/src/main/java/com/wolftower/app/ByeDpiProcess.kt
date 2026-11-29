package com.wolftower.app

import android.content.Context
import android.os.Build
import java.io.File
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Запускает ByeDPI (libciadpi.so) как отдельный процесс с SOCKS5 на localhost. */
class ByeDpiProcess(private val ctx: Context) {
    private var proc: Process? = null

    /**
     * true только если процесс жив и порт уже принимает соединения.
     * Если с первого раза не вышло, собирает диагностику в лог:
     *  1) самопроверка бинарника (`-v`);
     *  2) повтор с отладкой ByeDPI (-x1), чтобы увидеть его собственный вывод;
     *  3) минимальный запуск без стратегий: отделяет «плохие аргументы» от «бинарник/система».
     */
    fun start(port: Int, args: List<String>, onLog: (String) -> Unit): Boolean {
        val bin = File(ctx.applicationInfo.nativeLibraryDir, "libciadpi.so")
        if (!bin.exists()) {
            onLog("Не найден ${bin.path}. Проверь сборку CMake и third_party/byedpi.")
            return false
        }
        if (startOnce(bin, port, args, onLog)) return true

        selfTest(bin, onLog)

        onLog("Диагностика: повтор с отладкой ByeDPI (-x1)")
        if (startOnce(bin, port, listOf("-x1") + args, onLog)) return true

        onLog("Диагностика: минимальный запуск без стратегий")
        if (startOnce(bin, port, listOf("-x1", "-X"), onLog)) {
            onLog("Минимальный запуск РАБОТАЕТ: проблема в аргументах стратегии, а не в бинарнике")
            stop()
        } else {
            onLog("Даже минимальный запуск не открыл порт: проблема в бинарнике или ограничениях системы")
        }
        return false
    }

    private fun startOnce(bin: File, port: Int, args: List<String>, onLog: (String) -> Unit): Boolean {
        val cmd = listOf(bin.path, "-i", "127.0.0.1", "-p", port.toString()) + args
        onLog("Запуск ByeDPI на порту $port: ${args.joinToString(" ")}")
        try {
            val p = ProcessBuilder(cmd).redirectErrorStream(true).start()
            proc = p
            thread(isDaemon = true) {
                // После destroy() поток чтения получает IOException ("Stream closed").
                try {
                    p.inputStream.bufferedReader().forEachLine { onLog("byedpi: $it") }
                } catch (_: Exception) {
                }
            }
            // Ждём, пока порт откроется, либо процесс упадёт (например, порт занят)
            val deadline = System.currentTimeMillis() + 2500
            var lastErr = ""
            while (System.currentTimeMillis() < deadline) {
                if (!p.isAlive) {
                    onLog("ByeDPI завершился сразу после запуска (код ${p.exitValue()}): порт занят или неверные параметры")
                    proc = null
                    return false
                }
                try {
                    Socket().use { it.connect(InetSocketAddress("127.0.0.1", port), 150) }
                    return true
                } catch (e: Exception) {
                    lastErr = e.toString()
                    Thread.sleep(80)
                }
            }
            onLog("ByeDPI не открыл порт $port за 2,5 с (процесс жив: ${p.isAlive}; последняя ошибка подключения: $lastErr)")
            stop()
            return false
        } catch (e: Exception) {
            onLog("Ошибка запуска ByeDPI: ${e.message}")
            return false
        }
    }

    /** Запускает `libciadpi.so -v`: если даже это не работает, дело в самом бинарнике или правах. */
    private fun selfTest(bin: File, onLog: (String) -> Unit) {
        onLog("ABI: ${Build.SUPPORTED_ABIS.joinToString()}, libciadpi.so ${bin.length()} байт, canExecute=${bin.canExecute()}")
        try {
            val p = ProcessBuilder(listOf(bin.path, "-v")).redirectErrorStream(true).start()
            val out = StringBuilder()
            val t = thread(isDaemon = true) {
                try {
                    out.append(p.inputStream.bufferedReader().readText())
                } catch (_: Exception) {
                }
            }
            if (!p.waitFor(2, TimeUnit.SECONDS)) {
                onLog("ciadpi -v завис (больше 2 с)")
                p.destroyForcibly()
                return
            }
            t.join(300)
            onLog("ciadpi -v: код ${p.exitValue()}, вывод: ${out.toString().trim().take(200)}")
        } catch (e: Exception) {
            onLog("ciadpi -v не запустился: ${e.message}")
        }
    }

    /** Мягкая остановка, затем принудительная: иначе старый процесс может держать порт. */
    fun stop() {
        val p = proc ?: return
        proc = null
        try {
            p.destroy()
            if (!p.waitFor(700, TimeUnit.MILLISECONDS)) {
                p.destroyForcibly()
                p.waitFor(1000, TimeUnit.MILLISECONDS)
            }
        } catch (_: Exception) {
        }
    }
}
