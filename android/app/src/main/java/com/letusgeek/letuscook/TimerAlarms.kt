package com.letusgeek.letuscook

import android.Manifest
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray

/**
 * Minuteurs du mode cuisine → alarmes Android : la notification sonne à l'heure de fin,
 * même écran éteint ou appli fermée. La page envoie à chaque changement la liste complète des minuteurs en cours.
 */
object TimerAlarms {
    private const val PREFS = "timers"
    private const val KEY_IDS = "ids"

    fun sync(ctx: Context, list: JSONArray?) {
        val am = ctx.getSystemService(AlarmManager::class.java) ?: return
        val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        val wanted = HashSet<String>()

        for (i in 0 until (list?.length() ?: 0)) {
            val t = list!!.optJSONObject(i) ?: continue
            val id = t.optString("id")
            if (id.isBlank()) continue
            val endAt = t.optDouble("endAt", 0.0).toLong()
            if (endAt - now < 1000) continue
            wanted.add(id)
            val pi = pending(ctx, id, t.optString("name", "Minuteur"), t.optString("recipe", ""), PendingIntent.FLAG_UPDATE_CURRENT)!!
            // Alarme exacte si le téléphone l'autorise (sinon Android peut la décaler de quelques minutes)
            if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, endAt, pi)
            } else {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, endAt, pi)
            }
        }

        // Minuteurs arrêtés ou terminés : on annule leur alarme
        val old = prefs.getStringSet(KEY_IDS, emptySet()) ?: emptySet()
        for (id in old - wanted) {
            pending(ctx, id, "", "", PendingIntent.FLAG_NO_CREATE)?.let { am.cancel(it); it.cancel() }
        }
        prefs.edit().putStringSet(KEY_IDS, wanted).apply()
    }

    private fun pending(ctx: Context, id: String, name: String, recipe: String, flag: Int): PendingIntent? {
        val intent = Intent(ctx, TimerReceiver::class.java)
            .setAction("letuscook.timer.$id")   // une alarme par minuteur
            .putExtra("id", id).putExtra("name", name).putExtra("recipe", recipe)
        return PendingIntent.getBroadcast(ctx, id.hashCode(), intent, flag or PendingIntent.FLAG_IMMUTABLE)
    }

    const val CHANNEL = "timers"

    fun ensureChannel(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL) != null) return
        val ch = NotificationChannel(CHANNEL, "Minuteurs", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Sonne quand un minuteur du mode cuisine est terminé"
            setSound(
                RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM) ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION),
                AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build(),
            )
            enableVibration(true)
        }
        nm.createNotificationChannel(ch)
    }
}

class TimerReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        TimerAlarms.ensureChannel(ctx)
        val id = intent.getStringExtra("id") ?: return
        val name = intent.getStringExtra("name").orEmpty().ifBlank { "Minuteur" }
        val recipe = intent.getStringExtra("recipe").orEmpty()
        val open = PendingIntent.getActivity(
            ctx, 0,
            Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = NotificationCompat.Builder(ctx, TimerAlarms.CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_timer)
            .setContentTitle("⏰ $name : c'est prêt !")
            .apply { if (recipe.isNotBlank()) setContentText(recipe) }
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(open)
            .build()
        try { NotificationManagerCompat.from(ctx).notify(id.hashCode(), n) } catch (_: SecurityException) { }
    }
}
