package com.boobox.reader

import android.graphics.*
import org.json.JSONObject
import kotlin.math.*

/** All drawing coordinates match the reader's 72 CSS pixel control. Used only on ListeningBall. */
internal class ListeningPainter {
    private val p = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val path = Path()
    private val box = RectF()
    private val hues = intArrayOf(0x48ffbd,0x52eaff,0x83baff,0xc39aff,0xff91d0,0xffb353)
    private val peaks = FloatArray(6)
    private var power = 0f

    private fun fill(color: Int) {
        p.style = Paint.Style.FILL
        p.color = color
    }
    private fun line(color: Int, width: Float) {
        p.style = Paint.Style.STROKE
        p.strokeWidth = width
        p.strokeCap = Paint.Cap.ROUND
        p.color = color
    }

    // 收起播放时，只有频谱逐帧变化。复用一张小底图，避免每帧重算阴影和缩放封面。
    private var background: Bitmap? = null
    private var cachedState: JSONObject? = null
    private var cachedCover: Bitmap? = null

    fun draw(c: Canvas, data: JSONObject, width: Float, cover: Bitmap?, levels: FloatArray?, now: Long) {
        if (width != 72f || data.optString("phase") != "playing") {
            drawBase(c, data, width, cover, now)
            return
        }
        val left = if (data.optBoolean("right")) 116f else 0f
        val size = ceil(88 * data.getDouble("scale").coerceIn(0.5, 8.0)).toInt()
        val image = background?.takeIf { it.width == size }
            ?: Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888).also { background = it }
        // update 每次传入新的不可变状态快照，包括进度、主题和频谱开关。
        if (cachedState !== data || cachedCover !== cover) {
            image.eraseColor(Color.TRANSPARENT)
            val base = Canvas(image)
            base.scale(size / 88f, size / 88f)
            base.translate(-left, 0f)
            drawBase(base, data, width, cover, now)
            cachedState = data
            cachedCover = cover
        }
        box.set(left, 0f, left + 88f, 88f)
        fill(Color.WHITE)
        c.drawBitmap(image, null, box, p)
        if (levels == null) return
        c.translate(left + 44f, 44f)
        path.reset()
        path.addCircle(0f, 0f, 24.5f, Path.Direction.CW)
        c.clipPath(path)
        wave(c, data.optString("style"), levels, (now % 1000000) * .001f)
    }

    private fun drawBase(c: Canvas, data: JSONObject, width: Float, cover: Bitmap?, now: Long) {
        val right = data.optBoolean("right")
        val sign = if (right) -1f else 1f
        val bg = data.optInt("bg") or Color.BLACK
        val ink = data.optInt("ink") or Color.BLACK
        val accent = data.optInt("accent") or Color.BLACK
        val phase = data.optString("phase")
        val pct = data.optDouble("progress", 0.0).toFloat().coerceIn(0f,100f)
        val t = (now % 1000000) * .001f
        c.translate(if (right) 160f else 44f, 44f)
        box.set(if (right) 36-width else -36f, -36f, if (right) 36f else width-36, 36f)
        fill(bg)
        p.setShadowLayer(5f, 0f, 2f, 0x38000000)
        c.drawRoundRect(box,36f,36f,p)
        p.clearShadowLayer()
        line((ink and 0xffffff) or 0x20000000, 1f)
        c.drawRoundRect(box,36f,36f,p)
        if (width > 74f) {
            c.save()
            path.reset()
            path.addRoundRect(box,36f,36f,Path.Direction.CW)
            c.clipPath(path)
            val alpha = ((width - 74f) * 255 / 114).toInt().coerceIn(0,255)
            val center = (width-36)/2f + 14f
            // Keep settings and close in the same visual order as the accessible controls.
            val gear = (center - 27f) * sign
            val close = (center + 27f) * sign
            c.save()
            c.translate(gear, -4f)
            line(ink,1.8f)
            p.alpha = alpha
            c.drawCircle(0f,0f,3f,p)
            c.drawCircle(0f,0f,6.4f,p)
            for (i in 0..7) {
                c.drawLine(0f,6.5f,0f,8.2f,p)
                c.rotate(45f)
            }
            c.restore()
            line(0xffe25555.toInt(),2f)
            p.alpha = alpha
            c.drawLine(close-5,-9f,close+5,1f,p)
            c.drawLine(close+5,-9f,close-5,1f,p)
            fill(ink)
            p.alpha = (alpha*.65f).toInt()
            p.textAlign = Paint.Align.CENTER
            p.textSize = 10f
            val text = data.optString("label")
            val length = p.measureText(text)
            if (length > 100f) p.textSize *= 100f/length
            c.drawText(text, center * sign, 28f, p)
            c.restore()
        }
        c.save()
        path.reset()
        path.addCircle(0f,0f,25f,Path.Direction.CW)
        c.clipPath(path)
        if (cover != null) {
            box.set(-25f,-25f,25f,25f)
            fill(Color.WHITE)
            c.drawBitmap(cover,null,box,p)
        } else {
            c.drawColor(0xff345a64.toInt())
            line(Color.WHITE, 1.6f)
            c.drawRoundRect(-10f,-8f,10f,8f,2f,2f,p)
            c.drawLine(0f,-8f,0f,8f,p)
        }
        // 换段时即使还没有下一帧频谱，也保留相同的封面亮度。
        if (data.optString("style") != "off" || width > 95f || phase == "paused" || phase == "buffering") {
            c.drawColor(0x80000000.toInt())
        }
        when {
            phase == "buffering" -> {
                line(Color.WHITE,2.6f)
                c.drawArc(-12f,-12f,12f,12f,t*360f,265f,false,p)
            }
            phase == "paused" -> {
                fill(accent)
                c.drawCircle(0f,0f,16f,p)
                fill(Color.WHITE)
                path.reset()
                path.moveTo(-4f,-7f); path.lineTo(7f,0f); path.lineTo(-4f,7f); path.close()
                c.drawPath(path,p)
            }
            width > 95f -> {
                fill(Color.WHITE)
                c.drawRoundRect(-7f,-8f,-2f,8f,1f,1f,p)
                c.drawRoundRect(2f,-8f,7f,8f,1f,1f,p)
            }
        }
        c.restore()
        line((ink and 0xffffff) or 0x38000000,2.5f)
        c.drawCircle(0f,0f,26f,p)
        line(accent,2.5f)
        c.drawArc(-26f,-26f,26f,26f,-90f,pct*3.6f,false,p)
        if (pct > 0 && pct < 100) {
            fill(accent)
            val angle = pct * PI / 50
            c.drawCircle(26f*sin(angle).toFloat(),-26f*cos(angle).toFloat(),2f,p)
        }
    }

    private fun wave(c: Canvas, style: String, v: FloatArray, t: Float) {
        val r = (v.maxOrNull()!! * .85f + v.sum()/12).coerceAtMost(1f)
        power = .68f * power + .32f * r
        when (style) {
            "bars" -> for (i in v.indices) {
                val x = (i-2.5f)*6.2f
                val h = v[i].pow(.79f)*18.5f
                line(hues[i] or Color.BLACK,4.3f)
                c.drawLine(x,9f,x,7f-h,p)
                peaks[i] = max(h,peaks[i]-1f)
                if (peaks[i]-h > 4) {
                    p.strokeWidth = 1.8f
                    c.drawLine(x-1,6-peaks[i],x+1,6-peaks[i],p)
                }
            }
            "dots" -> for (x in -3..3) for (y in -2..2) {
                val f = (x+3)*5f/6
                val strength = v[f.toInt()]*(1-f%1) + v[ceil(f).toInt()]*(f%1)
                val l = (1+3.5f*strength*(1-x*x/14f)-abs(y)).coerceIn(0f,1f)
                if (l > 0) {
                    fill(if (y == 0) Color.WHITE else hues[f.toInt()] or Color.BLACK)
                    p.alpha = (255*sqrt(l)).toInt()
                    c.drawCircle(x*5f,y*5f,1.38f+.55f*l+.18f*sin(x*.95f-t*3),p)
                }
            }
            "aurora" -> {
                for (j in 2 downTo 0) {
                    val angle = t*1.62f + j*2.0944f
                    val radius = 5.4f + 11.5f*power + j*1.12f
                    val x = cos(angle)*(1.8f+5.8f*power)
                    val y = sin(angle)*(1.4f+4.6f*power)
                    line(when(j) { 0 -> 0xff6fffe3.toInt(); 1 -> 0xffb5caff.toInt(); else -> Color.WHITE },1.3f)
                    p.alpha = 210-35*j
                    path.reset()
                    for (k in 0..72) {
                        val u = k*.08726646f
                        val rad = radius*(1+.14f*sin(3*u+angle)+.09f*cos(2*u-angle*1.6f)+.07f*r*sin(5*u-t))
                        val a = .48f*x+cos(u)*rad
                        val b = .48f*y+sin(u)*rad
                        if (k==0) path.moveTo(a,b) else path.lineTo(a,b)
                    }
                    path.close()
                    c.drawPath(path,p)
                    p.alpha = 55
                    p.style = Paint.Style.FILL
                    c.drawCircle(x,y,radius,p)
                }
            }
            else -> for (j in 1 downTo 0) {
                line(if (j==0) Color.WHITE else 0xcc8debe4.toInt(), if (j==0) 2.2f else 1.55f)
                path.reset()
                for (k in -36..36) {
                    val x = k*.5f
                    val y = cos(x*PI.toFloat()/36).coerceAtLeast(0f).pow(1.3f) * r *
                        (9*sin(.43f*x-t*6+j*2)+2*sin(.8f*x+t*4))
                    if (k == -36) path.moveTo(x,y) else path.lineTo(x,y)
                }
                c.drawPath(path,p)
            }
        }
    }
}
