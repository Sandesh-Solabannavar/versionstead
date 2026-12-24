import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { useContext } from "react";
import { DialogPortalContainer } from "./dialog-portal";
import { cn } from "../../lib/utils";

export const Menu = MenuPrimitive.Root;
export const MenuTrigger = MenuPrimitive.Trigger;
export function MenuPopup({
  children,
  className,
  align = "end",
  ...props
}: MenuPrimitive.Popup.Props & Pick<MenuPrimitive.Positioner.Props, "align">) {
  return (
    <MenuPrimitive.Portal container={useContext(DialogPortalContainer)}>
      <MenuPrimitive.Positioner align={align} sideOffset={4} className="z-[130]">
        <MenuPrimitive.Popup className={cn("connection-menu dropdown-glass", className)} {...props}>
          {children}
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}
export function MenuItem({ className, ...props }: MenuPrimitive.Item.Props) {
  return <MenuPrimitive.Item className={cn("connection-menu-item", className)} {...props} />;
}
/** An anchor styled as a menu item; the menu closes when it is followed. */
export function MenuLinkItem({ className, ...props }: MenuPrimitive.LinkItem.Props) {
  return (
    <MenuPrimitive.LinkItem
      className={cn("connection-menu-item", className)}
      closeOnClick
      {...props}
    />
  );
}
