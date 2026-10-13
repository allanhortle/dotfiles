-- Focuses or closes one tab: `osascript chrome-fzf-tab.scpt activate 12345`.
-- A tab id says nothing about where the tab sits, so both walk the windows
-- looking for it, reading the ids of a whole window at a time.
--
-- `osascript chrome-fzf-tab.scpt open URL…` loads the first URL in the front
-- window's current tab and any others in new tabs beside it.
on run argv
	set theAction to item 1 of argv

	if theAction is "open" then
		openUrls(rest of argv)
		return
	end if

	set theId to item 2 of argv

	tell application "Google Chrome"
		repeat with theWindow in windows
			set tabIds to id of tabs of theWindow

			repeat with i from 1 to count of tabIds
				if (item i of tabIds) as text is theId then
					if theAction is "close" then
						close tab i of theWindow
					else
						set active tab index of theWindow to i
						set index of theWindow to 1
						activate
					end if

					return
				end if
			end repeat
		end repeat
	end tell
end run

on openUrls(theUrls)
	tell application "Google Chrome"
		if (count of windows) is 0 then make new window

		set theWindow to window 1
		set URL of active tab of theWindow to item 1 of theUrls

		repeat with theUrl in rest of theUrls
			tell theWindow to make new tab with properties {URL:theUrl}
		end repeat

		set index of theWindow to 1
		activate
	end tell
end openUrls
