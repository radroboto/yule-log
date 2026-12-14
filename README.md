# Yule Log

A personal "yule log" page: your Spotify music with your own background videos, plus a music-video mode.
Everything you set up (scenes, uploaded videos, sign-in) stays in your own browser.

## One-time Spotify setup (about 5 minutes, needs Spotify Premium)
1. Go to https://developer.spotify.com/dashboard and log in with your Spotify account.
2. Click **Create app**. Name: `Yule Log`. Description: `Personal player`.
3. Under **Redirect URIs** paste the page address exactly, with the slash at the end:
   `https://radroboto.github.io/yule-log/`
4. Under "Which API/SDKs are you planning to use?" tick **Web API** and **Web Playback SDK**. Accept the terms, **Save**.
5. Open the app's **Settings** and copy the **Client ID** (32 letters and numbers).
6. Open the page, paste the Client ID, sign in with Spotify.
7. To let family members use it, add their Spotify email under **User Management** in the dashboard (up to 5 people).

## Put it on the iPad and Mac
- **iPad:** open the page in Safari, tap Share, then **Add to Home Screen**. It opens full screen like an app.
- **Mac:** open the page in Safari, choose File, then **Add to Dock**.

## How to use it
- **Quickest way:** play music in Spotify like normal, open the page, tap **🎞 Pick video** and choose what's on screen. That's it.
- **Scenes:** a scene is your music (a Spotify playlist or hand-picked songs) plus the video that plays with it.
  Videos come from three places:
  - **Built in:** fireplace, candlelight, Christmas lights, snowy cabin, snowfall, northern lights, starry night, rain on the window.
  - **My videos:** YouTube videos (play muted, on repeat, so your Spotify music plays over them). Five come preloaded.
    Paste any YouTube link with a name in the video picker and it's saved here for reuse.
  - A video file from the device, or an .mp4 link.
- **Video for this song:** while a song plays, tap it to give that song its own video.
- **Music videos:** turns on YouTube music videos for the songs in the scene, with sound. Spotify pauses while it's on.
  Add a free YouTube Data API key in Settings to find videos automatically, or paste a YouTube link per song.
- **Speaker:** choose where the music plays (iPad, phone, Mac, smart speaker). On the Mac you can also tick
  "Play the music in this browser" in Settings. iPad can't play Spotify inside a web page, so there the Spotify app plays the sound.
- **Moving scenes between devices:** Settings, Copy scenes, then Paste scenes on the other device. Uploaded video files stay on the device they were added on.
