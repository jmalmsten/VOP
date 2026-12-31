# v26.2.24

## Notes: 
The second release since the big move to GitHub. Released just on the brink of new years eve. Next version will be v27.1.x . Have fun, kids! And I hope the next year will be a better one!

### Older notes:

I have now gotten into the habit of marking changes with the patch number so it's easier to keep track of what happened when between releases. 

If you noticed that things jumped from v26.1.3 to 26.2.4 without a release. It's because I realized I messed up in my philosopy for the version numbering. From now on. Once A release is made, like for v26.1.x, the release number gets bumped for subsequent patches. And The patches get numbered v26.2.1 and so on. This means that the release on GitHub is made with the latest patches and won't get new patches afterwards. So the next release will be something like v26.2.15 or something. I don't know exactly when. I don't have a set in stone release cycle for this repo. 

## Added:
-  **Patch 1: #247 - Full Screen preview window -** Pressing the full screen button for the preview screen should now make that section full screen. By using this, it's now possible to simply open a new browser window with the VOP GUI, move it to another screen and hit the full screen button. That gives you a full screen preview. And it also updates when the main window updates. Both on main page and on calibration page. 

- **Patch 1: Separator of Pages and ADM mode toggle -** Added a little separator to make it more obvious that the ADM mode toggle is a toggle not a full page. 

- **Patch 1: Expanding the above full screen preview button to the Sheets area as well.**

- **Patch 2: Screen timeout -** To save on the screens lifetime and processing cycles. A screen timeout has been added that will turn off the screen after 15 minutes of inactivity (1 min during initial testing) and also freeze the idle animation so it doesn't waste energy on frames that aren't being shown anywhere. Just interact with the webGUI to unsuspend it. 

- **Patch 3: webGUI now has a suspended state -** When screen goes into timeout, there's now a third state, color coded yellow, to show that the screen output has been suspended. 

- **Patch 10: Adding a bunch of image formats for input -** Adding .jpeg (jpg was available before this patch), .webp, .bmp, .pbm, pgm, ppm, .jp2 and .avif to the list of image formats that can be used as images for extrusions and smears. 

- **Patch 13: Added Projection Monitor Resolution switching. -** This feature is both to enable users to sacrifice the resolution of the VOP for the exposure while gaining fps during said exposure. And it is in preparation of another fun little feature I have in mind (tbd). 

- **Patch 14: Added Screen Stretch Correction (SSC). -** This came up as a need as patch 13 revealed that my particular projection hdmi screen adds a stretch to non-native images to fill its screen. This messes with the aspect ratio math down the line. So with this new control, the user can tell the VOP what the screen itself does to the image that the VOP can't control directly. This comes as in the form of a multi stage menu. It defaults to Off. That just naively assumes the screen shows the pixels its fed 1:1 in PAR. When active. We have a new dropdown to use Auto or Custom. Auto is defaulted, and that tries to use the native resolution to guess what the screen is trying to fit the image into. Custom lets you manually type in a w:h Aspect Ratio in case neither Off or Auto gives the correct shape. 

- **Patch 15: Adding LUT system for more accurate transfers. -** In order to make this machine more accurate for work later on. I put in tools to build a LUT that corrects for the projection screen and keeps things as linear as possible while showing images results that are close to the intended result. 

- **Patch 17: Adding ability to move a row up and down the exposure sheets. -** FINALLY we can move rows without having to retype them. :)

- **Patch 18: Adding .OBJ as a valid file format for upload, enabling wireframes. -** Scary stuff here. Dipping toes into meshes. But don't get your hopes up. This feature can at best load a straight .OBJ file with no textures and no animations. And it can show that 3D model in one of four modes: 
    - **Wireframe -** a pure seethrough wireframe.
    - **Occlusion -** the same wireframe, but with faces filled with black so it's no longer see-through
    - **Holdout Matte -** as the name implies, this one fills the faces with white so that you get a silhouette that can be used to burn in holdouts. A simple white on black render.
    - **Holdout Matte Inverted -** also self explanatory. Same as regular Holdout Matte, but for this one it's black model on white background. 
Again, do not get your hopes up here. There's no plans to add textures or lighting or anything fancy like that. If you want that, you should try rendering an animation with Blender and upload it to the VOP as a sequence and move those frames around. If you know how to add a fully featured PBR system. Fork the repo, do it yourself and show the results to me. 

- **Patch 19: Arbitrary amount of sub-keyframes! -** Finally! another long term thing I've wanted to add. In MDS mode, you can now choose yourself how many sub-keyframes should be used for each exposure. This both lets you do comples smearing/light streaks and lets you do transitions of colors through a gradient of PG's. 

- **Patch 20: Ability to move the sub-keys around added -** Though only within their master-keys. Not between master-keys.

## Changed:

- **Patch 1: Fixing layout -** Rearranged a few of the sections to better use the screen real estate. 

- **Patch 5: Moving ADM toggle -** I realized that if it's hard for me to remember that the `ADM` button is not a page, but a toggle... It's downright impossible for those outside my head to know this as well. So I have now moved it from the row of pages to the row under the `EXECUTE SEQUENCE` button and made it into a regular checkbox to make it more clear what it does and it also makes more sense to have it near where the buttons for `ADM` will appear anyway.  

- **Patch 8: Moving Defect Mapping buttons -** Moved the Defect Mapping buttons so it's underneath the rest of the white balance bits. 

- **Patch 9: Moved Peak White to the bottom -** As this is not a feature often used (or at all at the moment when bracketing isn't really working). I to moved this whole section to the bottom of the calibration page. 

- **Patch 21: Hiding the last subkeys inputs for interpolation and weight -** Just makes more sense to not show it at all. 

- **Patch 22: Rebuilt the way the bouncy idle logo is scaled -**
  
- **Patch 23: Unified how the SSS and MDS exposure sheets look -** The POS and ROT of the mags used to fill up the remaining space. Now they have fixed widths just like on the MDS sheet.

## Fixed:

- **Patch 1: Narrow browser window hides preview area. -** When doing the layout changes above. It looks fine on 16:9 1080p screens. But when narrower screens are used. The previw area gets cut off and eventually hidden completely off-screen. This has been adjusted to fix it. 

- **Patch 2: Silencing redundant logs -** When adding the screen timeout I found that the journalctl is spammed with redundant lines where ddcutil tries to find a desktop and there of course is none. So I silenced those logs with a -q flags so they don't clutter up the logs. 

    Edit: this turned out to break things so the silencing has been redacted for now with Patch 3.

- **Patch 3: Fixing the screen timeout -** Turned out the implementation of the screen timeout was a bit naive. So I have done the screen timeout a bit differently now. 

- **Patch 4: Narrow viewport fix and fit_z fix -** To make the webGUI more usable on narrow viewports like phones. I had to add in a little css to rearrange the buttons for the mags. Shouldn't change layout on the desktop view in full HD screens. 

    `fit_z` also was still not fixed. Went ahead and did that. 

- **Patch 6: General comment cleanup -** As the repo has moved from codeberg to github. And issue numbers don't match. I have elected to try to clean out all the issue numbers that are referenced in the codebase comments. I have also tried to remove other cryptic references that can't be deduced with information that is in the codebase itself or a wiki page. All to make it less confusing for people outside my head to navigate the codebase. 

- **Patch 6: removed instructions.md -** Since alignment and focus is done in the webGUI that file was now deemed redundant.

- **Patch 7: Fixed unused admClear() -** During cleanup in Patch 6 I found that admClear() was not actually used anywhere and the button that should call it was not used either. Should be fixed now. 

- **Patch 10: Jpeg not identified -** Found that while jpg is loaded as expected. jpeg however was not loaded and the VOP behaved like the mag was empty by showing just a white image. This has been remedied by simply adding "jpeg" to the list of acceptable image formats. Not sure why this wasn't done before today. 

- **Patch 11: Fixing some of the flickery exposures -** adding a variable to turn off adjust_maximum_thr by setting it to 0.0 so it doesnt' adjust the brightness of the captures. This hopefully makes for less flickery sequences. Especially with live-action transfers. 

- **Patch 12: More exposure flicker fixes -** Rebuilding how the VOP counts time. This also to minimize flickering. 

- **Patch 16: fixing phantom keyframes from appearing when switching devices -** Hopefully this will  make it so users don't have to remove dummy keyframes when moving between a laptop, desktop or phone to another device with the same exposure sheet session. 

- **Patch 24: Fixed screen staying asleep when restarting or updating the VOP -** Before this fix. If the screen was asleep from disuse during restarting of the VOP (like when using the update scripts), the screen would stay asleep until a full cycle of bootup, wait for sleep, then wake up again had gone through. It was a minor issue, but I just wanted to fix it as it irritated me during my many restarts of the service. So now it shouldn't get stuck in  this state.